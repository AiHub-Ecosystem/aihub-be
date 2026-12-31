import { internalError } from '@/common/errors/app-error';
import { ORGANIZATION_READ_ADMISSION } from '@/modules/identity/membership/application/organization-admission';
import type { OrganizationMembershipRole } from '@/modules/identity/membership/application/organization-membership.port';

// The caller's username rides along because surfaces that record who handled an
// organization-owned credential report it in the same response (ADR-0027 as amended), and
// resolving it here costs no second read.
export const RESOLVE_MEMBERSHIP_SQL = `
  SELECT
    membership.organization_id,
    membership.user_account_id,
    caller.username,
    organization.status AS organization_status,
    membership.role,
    membership.status AS membership_status
  FROM organization_members AS membership
  INNER JOIN organizations AS organization
    ON organization.id = membership.organization_id
  INNER JOIN user_accounts AS caller
    ON caller.id = membership.user_account_id
  WHERE membership.user_account_id = $1
    AND membership.organization_id = $2
  LIMIT 1
`;

// One page of the caller's Organizations, then each one's first members. The
// page is cut over Organizations ($3 = limit + 1, so the extra row says there
// is more), never over member rows, so an Organization is not split. The
// caller's active membership is checked on every page. `member_count` counts
// every active member; only the first $4 are listed (ADR-0133).
export const LIST_ROSTER_SQL = `
  WITH page AS (
    SELECT
      caller.organization_id,
      organization.name AS organization_name,
      organization.status AS organization_status,
      to_jsonb(organization.entitlements) AS organization_entitlements,
      identity_readiness.status AS identity_config_status,
      caller.role AS caller_role
    FROM organization_identity_readiness_for_account($1) AS identity_readiness
    INNER JOIN organization_members AS caller
      ON caller.organization_id = identity_readiness.organization_id
      AND caller.user_account_id = $1
      AND caller.status = 'active'
    INNER JOIN organizations AS organization
      ON organization.id = caller.organization_id
    WHERE ($2::text IS NULL OR caller.organization_id > $2)
    ORDER BY caller.organization_id ASC
    LIMIT $3
  )
  SELECT
    page.*,
    roster.member_username,
    roster.member_role,
    roster.member_count
  FROM page
  CROSS JOIN LATERAL (
    SELECT
      member_account.username AS member_username,
      member.role AS member_role,
      (count(*) OVER ())::int AS member_count
    FROM organization_members AS member
    INNER JOIN user_accounts AS member_account
      ON member_account.id = member.user_account_id
    WHERE member.organization_id = page.organization_id
      AND member.status = 'active'
    ORDER BY member_account.username ASC
    LIMIT $4
  ) AS roster
  ORDER BY page.organization_id ASC, roster.member_username ASC
`;

/**
 * A surface's admitted Membership Roles, with the check that one is declared.
 *
 * The roles travel as a query parameter rather than as text spliced into the
 * statement, so the policy can never alter the query's shape. An empty set is
 * refused rather than passed on: a surface that admits no Membership Role is a
 * policy mistake, and it would silently become a read with no authorization.
 */
export function admittedRoles(
  roles: readonly OrganizationMembershipRole[],
): readonly OrganizationMembershipRole[] {
  if (roles.length === 0) {
    throw internalError(
      'organization read admission must admit at least one Membership Role',
    );
  }
  return roles;
}

export const MEMBERSHIP_LIST_ADMISSION =
  ORGANIZATION_READ_ADMISSION.membership_list;

// Authorization stays inside this query because ADR-0051 requires it and the
// rows to come from one point-in-time snapshot. The policy it enforces is read
// from the shared table rather than repeated here.
export const LIST_ORGANIZATION_MEMBERS_SQL = `
  SELECT
    authority.allowed AS authorized,
    page.member_username,
    page.member_role,
    page.member_status
  FROM (
    SELECT EXISTS (
      SELECT 1
      FROM organization_members AS caller
      INNER JOIN organizations AS organization
        ON organization.id = caller.organization_id
      WHERE caller.organization_id = $1
        AND caller.user_account_id = $2
        AND caller.status = 'active'
        AND caller.role = ANY($3::text[])
        ${
          MEMBERSHIP_LIST_ADMISSION.suspensionClosesSurface
            ? "AND organization.status = 'active'"
            : ''
        }
    ) AS allowed
  ) AS authority
  LEFT JOIN LATERAL (
    SELECT
      member_account.username AS member_username,
      membership.role AS member_role,
      membership.status AS member_status
    FROM organization_members AS membership
    INNER JOIN user_accounts AS member_account
      ON member_account.id = membership.user_account_id
    WHERE authority.allowed
      AND membership.organization_id = $1
      AND membership.status = $4
      AND ($5::text IS NULL OR member_account.username > $5)
    ORDER BY member_account.username ASC
    LIMIT $6
  ) AS page ON true
  ORDER BY page.member_username ASC NULLS LAST
`;
