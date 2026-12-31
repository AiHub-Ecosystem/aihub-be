import { isRecord } from '@/common/is-record';
import {
  type ClosingAccountMembership,
  type ReleaseClosingAccountMembershipsInput,
  type ReleaseClosingAccountMembershipsResult,
  soleOwnedOrganizations,
} from '@/modules/identity/membership/application/account-closure-memberships';
import {
  auditStamp,
  recordOrganizationAuditEvent,
} from '@/modules/identity/shared/infrastructure/organization-audit-event.store';

import { integerValue } from '@/common/postgres/row-readers';
import {
  invalidIdentityData,
  membershipRoleValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import { identityRows } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

type IdentitySqlClient = Parameters<typeof identityRows>[0];

/**
 * Takes every Organization the closing account is active in `FOR UPDATE`, in
 * id order, before any membership: the same first lock a membership mutation
 * takes, so a concurrent demotion, disable, or transfer either commits first
 * and is counted below or waits for the closure.
 */
const LOCK_CLOSING_ACCOUNT_ORGANIZATIONS_SQL = `
  SELECT organization.id
  FROM organizations AS organization
  WHERE organization.id IN (
    SELECT organization_id
    FROM organization_members
    WHERE user_account_id = $1
      AND status = 'active'
  )
  ORDER BY organization.id ASC
  FOR UPDATE OF organization
`;
const LOCK_ORGANIZATION_CODECS = { id: 'pg/text@1' } as const;
const MEMBERSHIP_CODECS = {
  organization_id: 'pg/text@1',
  organization_name: 'pg/text@1',
  role: 'pg/text@1',
  username: 'pg/text@1',
  other_active_owners: 'pg/int4@1',
} as const;

const CLOSING_ACCOUNT_MEMBERSHIPS_SQL = `
  SELECT
    membership.organization_id,
    organization.name AS organization_name,
    membership.role,
    member_account.username,
    (
      SELECT COUNT(*)::int
      FROM organization_members AS other
      WHERE other.organization_id = membership.organization_id
        AND other.user_account_id <> membership.user_account_id
        AND other.role = 'owner'
        AND other.status = 'active'
    ) AS other_active_owners
  FROM organization_members AS membership
  INNER JOIN organizations AS organization
    ON organization.id = membership.organization_id
  INNER JOIN user_accounts AS member_account
    ON member_account.id = membership.user_account_id
  WHERE membership.user_account_id = $1
    AND membership.status = 'active'
  ORDER BY membership.organization_id ASC
  FOR UPDATE OF membership
`;

/** Suspension does not shield a membership from closure (ADR-0210). */
const DISABLE_CLOSING_ACCOUNT_MEMBERSHIPS_SQL = `
  UPDATE organization_members
  SET status = 'disabled'
  WHERE user_account_id = $1
    AND status = 'active'
`;

interface LockedMembership extends ClosingAccountMembership {
  readonly username: string;
}

function lockedMembership(value: unknown): LockedMembership {
  if (!isRecord(value)) throw invalidIdentityData();
  const organizationId = stringValue(value, 'organization_id');
  const organizationName = stringValue(value, 'organization_name');
  const role = membershipRoleValue(value, 'role');
  const username = stringValue(value, 'username');
  const otherActiveOwners = integerValue(value, 'other_active_owners');
  if (
    organizationId === undefined ||
    organizationName === undefined ||
    role === undefined ||
    username === undefined ||
    otherActiveOwners === undefined
  ) {
    throw invalidIdentityData();
  }
  return {
    organizationId,
    organizationName,
    role,
    username,
    otherActiveOwners,
  };
}

/**
 * Runs inside the closure transaction the caller opened, so the status
 * change, the session revocation, and every membership release commit or
 * roll back together. Writes one `membership.disabled` event per
 * Organization, naming the closure as its cause.
 */
export async function releaseClosingAccountMemberships(
  transaction: IdentitySqlClient,
  input: ReleaseClosingAccountMembershipsInput,
): Promise<ReleaseClosingAccountMembershipsResult> {
  await identityRows(
    transaction,
    LOCK_CLOSING_ACCOUNT_ORGANIZATIONS_SQL,
    [input.userAccountId],
    LOCK_ORGANIZATION_CODECS,
  );
  const memberships = (
    await identityRows(
      transaction,
      CLOSING_ACCOUNT_MEMBERSHIPS_SQL,
      [input.userAccountId],
      MEMBERSHIP_CODECS,
    )
  ).map(lockedMembership);

  const organizations = soleOwnedOrganizations(memberships);
  if (organizations.length > 0) {
    return { kind: 'sole_owner', organizations };
  }

  await identityRows(transaction, DISABLE_CLOSING_ACCOUNT_MEMBERSHIPS_SQL, [
    input.userAccountId,
  ]);
  for (const membership of memberships) {
    await recordOrganizationAuditEvent(
      transaction,
      auditStamp(
        {
          context: { requestId: input.requestId },
          organizationId: membership.organizationId,
        },
        input.actorUserAccountId,
        input.occurredAt,
        input.actorSource,
      ),
      {
        action: 'membership.disabled',
        targetUserAccountId: input.userAccountId,
        username: membership.username,
        role: membership.role,
        cause: 'account_closure',
      },
    );
  }
  return { kind: 'released', disabledMemberships: memberships.length };
}
