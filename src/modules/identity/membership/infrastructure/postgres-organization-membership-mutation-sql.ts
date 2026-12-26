export { LOCK_ORGANIZATION_FOR_MUTATION_SQL } from '@/modules/identity/shared/infrastructure/postgres/organization-mutation-sql';

export const LOCK_MEMBERSHIPS_FOR_MUTATION_SQL = `
  SELECT
    membership.organization_id,
    membership.user_account_id,
    member_account.username,
    membership.role,
    membership.status AS membership_status
  FROM organization_members AS membership
  INNER JOIN user_accounts AS member_account
    ON member_account.id = membership.user_account_id
  WHERE membership.organization_id = $1
    AND (
      membership.user_account_id = $2
      OR member_account.username = $3
    )
  ORDER BY membership.user_account_id ASC
  FOR UPDATE OF membership
`;

export const COUNT_ACTIVE_OWNERS_SQL = `
  SELECT COUNT(*)::int AS owner_count
  FROM organization_members
  WHERE organization_id = $1
    AND role = 'owner'
    AND status = 'active'
`;

export const CHANGE_ROLE_SQL = `
  UPDATE organization_members
  SET role = $3
  WHERE organization_id = $1
    AND user_account_id = $2
    AND status = 'active'
  RETURNING role, status AS membership_status
`;

export const DISABLE_MEMBERSHIP_SQL = `
  UPDATE organization_members
  SET status = 'disabled'
  WHERE organization_id = $1
    AND user_account_id = $2
    AND status = 'active'
  RETURNING role, status AS membership_status
`;

export const PROMOTE_TRANSFER_TARGET_SQL = `
  UPDATE organization_members
  SET role = 'owner'
  WHERE organization_id = $1
    AND user_account_id = $2
    AND status = 'active'
  RETURNING role, status AS membership_status
`;

export const DEMOTE_TRANSFER_CALLER_SQL = `
  UPDATE organization_members
  SET role = 'admin'
  WHERE organization_id = $1
    AND user_account_id = $2
    AND role = 'owner'
    AND status = 'active'
  RETURNING role
`;

/**
 * The active API keys the member created or last rotated, read in the same
 * transaction that removed their authority. Both columns are indexed, so the
 * read is two index probes behind the membership write it follows.
 */
export const MEMBER_HANDLED_API_KEYS_SQL = `
  SELECT id, name, key_prefix
  FROM api_keys
  WHERE organization_id = $1
    AND status = 'active'
    AND (created_by = $2 OR last_rotated_by = $2)
  ORDER BY created_at DESC, id ASC
`;
