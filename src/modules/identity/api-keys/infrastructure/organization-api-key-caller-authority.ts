import { isRecord } from '@/common/is-record';
import {
  type LockedCallerAuthority,
  type OrganizationApiKeyCallerRefusal,
  lockedCallerAuthority,
  organizationApiKeyCallerRefusal,
} from '@/modules/identity/api-keys/application/organization-api-key-policy';
import type { OrganizationApiKeySurface } from '@/modules/identity/membership/public/organization-admission';
import type { OrganizationStatus } from '@/modules/identity/organizations/application/organization-status.port';
import {
  invalidIdentityData,
  organizationStatusValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import { identityRows } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

import { LOCK_ORGANIZATION_SQL } from '@/modules/identity/shared/infrastructure/organization-api-key-attribution';

/**
 * The caller's Membership, read inside the mutation's transaction. The
 * Organization row is already locked by the mutation's own first statement —
 * the same first lock every disable, demotion, invitation, and key mutation
 * takes (ADR-0188, decision 6) — so this read sees the Membership an
 * authority change that committed earlier left behind, and one that starts
 * later waits behind the mutation.
 */
export const LOCK_CALLER_MEMBERSHIP_SQL = `
  SELECT
    membership.role,
    membership.status AS membership_status
  FROM organization_members AS membership
  WHERE membership.organization_id = $1
    AND membership.user_account_id = $2
`;

type IdentitySqlClient = Parameters<typeof identityRows>[0];

/**
 * Reads the caller's Membership under the Organization lock the mutation
 * already holds and evaluates the application policy against the
 * Organization status that same transaction read from the locked row. The
 * refusal — if any — is the policy's; this adapter only supplies the rows.
 * A missing Membership and a disabled one are the same refusal.
 */
export async function organizationApiKeyCallerRefusalFor(
  transaction: IdentitySqlClient,
  organizationId: string,
  actorUserId: string,
  surface: OrganizationApiKeySurface,
  organizationStatus: OrganizationStatus,
): Promise<OrganizationApiKeyCallerRefusal | undefined> {
  const rows = await identityRows(
    transaction,
    LOCK_CALLER_MEMBERSHIP_SQL,
    [organizationId, actorUserId],
    { role: 'pg/text@1', membership_status: 'pg/text@1' },
  );
  const authority: LockedCallerAuthority | undefined = lockedCallerAuthority(
    rows[0],
  );
  return organizationApiKeyCallerRefusal(
    authority,
    organizationStatus,
    surface,
  );
}

/**
 * The one first statement every key mutation makes: lock the Organization,
 * then evaluate the caller under that lock. Create, rotate and revoke share
 * this order, so a second key mutation waits instead of deadlocking.
 */
export async function lockOrganizationAndAuthorize(
  transaction: IdentitySqlClient,
  input: { readonly organizationId: string; readonly actorUserId: string },
  surface: OrganizationApiKeySurface,
): Promise<
  | {
      readonly kind: 'refusal';
      readonly refusal: OrganizationApiKeyCallerRefusal;
    }
  | {
      readonly kind: 'organization';
      readonly organization: Record<string, unknown>;
    }
> {
  const organizationRows = await identityRows(
    transaction,
    LOCK_ORGANIZATION_SQL,
    [input.organizationId],
    {
      id: 'pg/text@1',
      status: 'pg/text@1',
      entitlements: 'pg/jsonb@1',
    },
  );
  const organization = organizationRows[0];
  if (!isRecord(organization)) {
    return { kind: 'refusal', refusal: 'organization_unavailable' };
  }
  const refusal = await callerRefusal(
    transaction,
    input,
    surface,
    organization,
  );
  if (refusal !== undefined) {
    return { kind: 'refusal', refusal };
  }
  return { kind: 'organization', organization };
}

/**
 * The one caller-authority evaluation every key mutation makes under its
 * Organization lock: the policy decides, this only supplies the rows and
 * the locked Organization status, and create, rotate, and revoke share it.
 */
async function callerRefusal(
  transaction: IdentitySqlClient,
  input: { readonly organizationId: string; readonly actorUserId: string },
  surface: OrganizationApiKeySurface,
  organization: Record<string, unknown>,
): Promise<OrganizationApiKeyCallerRefusal | undefined> {
  const status = organizationStatusValue(organization, 'status');
  if (status === undefined) throw invalidIdentityData();
  return organizationApiKeyCallerRefusalFor(
    transaction,
    input.organizationId,
    input.actorUserId,
    surface,
    status,
  );
}
