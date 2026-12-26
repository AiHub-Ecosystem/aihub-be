import { AppError } from '@/common/errors/app-error';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import { ApiKeyAuthenticator } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import { generateOrganizationApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import { PostgresApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-api-key.repository';
import { PostgresOperatorApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-operator-api-key.repository';
import { ListOrganizationMemberships } from '@/modules/identity/membership/application/list-organization-memberships';
import { PostgresOrganizationMembershipRepository } from '@/modules/identity/membership/infrastructure/postgres-organization-membership.repository';
import { PostgresOrganizationStatusRepository } from '@/modules/identity/organizations/infrastructure/postgres-organization-status.repository';
import { ulid } from 'ulid';

import type {
  LiveContext,
  RehearsalGroup,
  RestoredContext,
} from './security-journal-restore-rehearsal.fixture';

interface OrganizationCase {
  readonly id: string;
  readonly revokedKey: {
    readonly id: string;
    readonly raw: string;
    readonly hash: string;
  };
  readonly accessKey: {
    readonly id: string;
    readonly raw: string;
    readonly hash: string;
  };
  readonly removedUser: { readonly id: string; readonly username: string };
  readonly demotedAdmin: { readonly id: string; readonly username: string };
  readonly transferredUser: { readonly id: string; readonly username: string };
}

interface GroupState {
  organizations: Record<string, OrganizationCase>;
  heldOrganizationId: string;
  transferTargetAfterClone: { readonly id: string; readonly username: string };
  entryIds: Record<string, string>;
}

const state: GroupState = {
  organizations: {},
  heldOrganizationId: '',
  transferTargetAfterClone: { id: '', username: '' },
  entryIds: {},
};

async function seedAccount(
  live: LiveContext,
  username: string,
): Promise<{ id: string; username: string }> {
  const id = `usr_${ulid()}`;
  await live.database.pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', clock_timestamp(), clock_timestamp())`,
    [id, username],
  );
  return { id, username };
}

function uniqueUsername(): string {
  return `rh_${ulid().slice(-20).toLowerCase()}`;
}

async function seedKey(
  live: LiveContext,
  organizationId: string,
  name: string,
): Promise<{ id: string; raw: string; hash: string }> {
  const key = generateOrganizationApiKey();
  await live.database.pool.query(
    `INSERT INTO api_keys
       (id, organization_id, key_hash, key_prefix, name, scopes, allowed_environments)
     VALUES ($1, $2, decode($3, 'hex'), $4, $5, ARRAY['writing.grade'], ARRAY['production'])`,
    [key.id, organizationId, key.hash, key.prefix, name],
  );
  return { id: key.id, raw: key.raw, hash: key.hash };
}

function requestContext(organizationId: string, userId: string) {
  return createRequestContext({
    requestId: `req_${ulid()}`,
    receivedAt: new Date(),
    deadlineMs: 5_000,
    organizationId,
    userId,
    scopes: [],
  });
}

async function authenticate(
  restored: RestoredContext,
  credential: { readonly id: string; readonly raw: string },
): Promise<boolean | string> {
  const repository = new PostgresApiKeyRepository(
    restored.identity,
    restored.identity,
  );
  const authenticator = new ApiKeyAuthenticator(
    repository,
    {
      get: async () => undefined,
      beginPositiveFill: () => ({
        freshUntil: Date.now() + 60_000,
        invalidationSequence: 0,
      }),
      set: async () => undefined,
      setMiss: async () => undefined,
      delete: async () => undefined,
    },
    {
      get: async () => 0,
      recordFailure: async () => 1,
      consumeSandboxKeyLookup: async () => true,
      consumeUncachedLookup: async () => ({ allowed: true }),
    },
  );
  try {
    await authenticator.authenticate({
      value: credential.raw,
      environment: 'production',
      clientIp: '198.51.100.1',
      forceFresh: true,
    });
    return true;
  } catch (error) {
    if (error instanceof AppError) return error.code;
    throw error;
  }
}

async function membership(
  restored: RestoredContext,
  organizationId: string,
  userId: string,
) {
  return new PostgresOrganizationMembershipRepository(
    restored.identity,
  ).resolveMembership({
    context: requestContext(organizationId, userId),
    organizationId,
    userId,
  });
}

async function canListMembers(
  restored: RestoredContext,
  organizationId: string,
  userId: string,
): Promise<boolean | string> {
  try {
    await new ListOrganizationMemberships(
      new PostgresOrganizationMembershipRepository(restored.identity),
    ).list({
      context: requestContext(organizationId, userId),
      userId,
      organizationId,
      status: 'active',
      limit: 20,
    });
    return true;
  } catch (error) {
    if (error instanceof AppError) return error.code;
    throw error;
  }
}

async function observeGroup(
  restored: RestoredContext,
): Promise<Record<string, unknown>> {
  const cases = state.organizations;
  const organizationIds = [
    ...Object.values(cases).map(({ id }) => id),
    state.heldOrganizationId,
  ];
  const result: Record<string, unknown> = { entryIds: state.entryIds };
  for (const [name, value] of Object.entries(cases)) {
    const actorMembership = await membership(
      restored,
      value.id,
      restored.actorId,
    );
    result[name] = {
      key: await authenticate(restored, value.revokedKey),
      accessKey: await authenticate(restored, value.accessKey),
      removedMembership: await membership(
        restored,
        value.id,
        value.removedUser.id,
      ),
      demotedAdminMembership: await membership(
        restored,
        value.id,
        value.demotedAdmin.id,
      ),
      transferredMembership: await membership(
        restored,
        value.id,
        value.transferredUser.id,
      ),
      actorMembership,
      adminCanList: await canListMembers(
        restored,
        value.id,
        value.demotedAdmin.id,
      ),
    };
  }
  result['heldOrganizationId'] = state.heldOrganizationId;
  result['unavailableTransferOrganizationId'] =
    state.organizations['unavailableTransfer']?.id;
  result['transferTargetAfterCloneId'] = state.transferTargetAfterClone.id;
  const activeOwners = await restored.database.pool.query<{
    organization_id: string;
    user_account_id: string;
    role: string;
    membership_status: string;
    account_status: string;
  }>(
    `SELECT members.organization_id, members.user_account_id, members.role,
            members.status AS membership_status, accounts.status AS account_status
     FROM organization_members AS members
     JOIN user_accounts AS accounts ON accounts.id = members.user_account_id
     WHERE members.role = 'owner' AND members.status = 'active'
       AND accounts.status = 'active'
       AND members.organization_id = ANY($1::text[])`,
    [organizationIds],
  );
  result['activeApprovedOwners'] = activeOwners.rows;
  const statuses = await restored.database.pool.query<{
    id: string;
    status: string;
  }>('SELECT id, status FROM organizations WHERE id = ANY($1::text[])', [
    organizationIds,
  ]);
  result['organizationStatuses'] = statuses.rows;
  return result;
}

async function insertOrganization(
  live: LiveContext,
  id: string,
): Promise<void> {
  await live.database.pool.query(
    `INSERT INTO organizations
       (id, name, status, entitlements, rate_limit_rpm, max_concurrent,
        monthly_request_quota, hard_stop_on_quota)
     VALUES ($1, $1, 'active', ARRAY['writing'], 60, 5, 100, false)`,
    [id],
  );
  await live.database.pool.query(
    `INSERT INTO organization_members (organization_id, user_account_id, role, status)
     VALUES ($1, $2, 'owner', 'active')`,
    [id, live.actorId],
  );
}

async function seedCase(
  live: LiveContext,
  name: string,
  roles: { removed?: boolean; demoted?: boolean; transferred?: boolean } = {},
): Promise<OrganizationCase> {
  const id = `org_rehearsal_${name}_${ulid()}`;
  await insertOrganization(live, id);
  const removedUser = await seedAccount(live, uniqueUsername());
  const demotedAdmin = await seedAccount(live, uniqueUsername());
  const transferredUser = await seedAccount(live, uniqueUsername());
  const tuples = [
    ...(roles.removed === true ? [[removedUser.id, 'member']] : []),
    ...(roles.demoted === true ? [[demotedAdmin.id, 'admin']] : []),
    ...(roles.transferred === true ? [[transferredUser.id, 'member']] : []),
  ];
  for (const [userId, role] of tuples) {
    await live.database.pool.query(
      `INSERT INTO organization_members (organization_id, user_account_id, role, status)
       VALUES ($1, $2, $3, 'active')`,
      [id, userId, role],
    );
  }
  return {
    id,
    revokedKey: await seedKey(live, id, `${name}-revoked`),
    accessKey: await seedKey(live, id, `${name}-access`),
    removedUser,
    demotedAdmin,
    transferredUser,
  };
}

async function recordIds(live: LiveContext): Promise<void> {
  const rows = await live.database.pool.query<{
    id: string;
    act: string;
    organization_id: string;
    state: Record<string, unknown>;
  }>(
    `SELECT id, act, organization_id, state FROM security_journal
     WHERE organization_id = ANY($1::text[])`,
    [
      [
        ...Object.values(state.organizations).map(({ id }) => id),
        state.heldOrganizationId,
      ],
    ],
  );
  const take = (key: string, act: string, organization: string): void => {
    const row = rows.rows.find(
      (item) => item.act === act && item.organization_id === organization,
    );
    if (row === undefined) throw new Error(`live journal act missing: ${key}`);
    state.entryIds[key] = row.id;
  };
  for (const [name, value] of Object.entries(state.organizations)) {
    if (name === 'keyRevoked') take('keyRevoked', 'api_key.revoked', value.id);
    if (name === 'memberRemoved')
      take('memberRemoved', 'membership.removed', value.id);
    if (name === 'adminDemoted')
      take('adminDemoted', 'membership.role_demoted', value.id);
    if (name === 'ownerTransfer')
      take('ownerTransfer', 'membership.ownership_transferred', value.id);
    if (name === 'unavailableTransfer')
      take('unavailableTransfer', 'membership.ownership_transferred', value.id);
    if (name === 'suspended')
      take('suspended', 'organization.suspended', value.id);
    if (name === 'withdrawn') {
      take('withdrawnSuspension', 'organization.suspended', value.id);
      const lift = rows.rows.find(
        (item) =>
          item.act === 'organization.restored' &&
          item.organization_id === value.id,
      );
      if (lift === undefined) throw new Error('withdrawal journal act missing');
      state.entryIds['withdrawnRestore'] = lift.id;
    }
  }
  take('held', 'organization.suspended', state.heldOrganizationId);
}

async function performOrganizationActs(live: LiveContext): Promise<void> {
  const { organizations } = state;
  const keyWriter = new PostgresOperatorApiKeyRepository(live.identity);
  const keyCase = organizations['keyRevoked'];
  if (keyCase === undefined) throw new Error('key case missing');
  const revoked = await keyWriter.revokeApiKey({
    apiKeyId: keyCase.revokedKey.id,
    actorUsername: live.actor,
    requestId: `req_${ulid()}`,
    occurredAt: new Date(),
  });
  if (revoked.kind !== 'revoked')
    throw new Error(`key revocation failed: ${revoked.kind}`);

  const membershipWriter = new PostgresOrganizationMembershipRepository(
    live.identity,
  );
  const mutate = (organizationId: string) => ({
    context: requestContext(organizationId, live.actorId),
    userId: live.actorId,
    organizationId,
  });
  const removed = organizations['memberRemoved'];
  if (removed === undefined) throw new Error('removal case missing');
  await membershipWriter.disable({
    ...mutate(removed.id),
    username: removed.removedUser.username,
  });
  const demoted = organizations['adminDemoted'];
  if (demoted === undefined) throw new Error('demotion case missing');
  await membershipWriter.changeRole({
    ...mutate(demoted.id),
    username: demoted.demotedAdmin.username,
    role: 'member',
  });
  const transfer = organizations['ownerTransfer'];
  if (transfer === undefined) throw new Error('transfer case missing');
  await membershipWriter.transfer({
    ...mutate(transfer.id),
    username: transfer.transferredUser.username,
  });

  const unavailable = organizations['unavailableTransfer'];
  if (unavailable === undefined)
    throw new Error('unavailable transfer case missing');
  const lateTarget = await seedAccount(live, uniqueUsername());
  state.transferTargetAfterClone = lateTarget;
  await live.database.pool.query(
    `INSERT INTO organization_members (organization_id, user_account_id, role, status)
     VALUES ($1, $2, 'member', 'active')`,
    [unavailable.id, lateTarget.id],
  );
  await membershipWriter.transfer({
    ...mutate(unavailable.id),
    username: lateTarget.username,
  });

  const statusWriter = new PostgresOrganizationStatusRepository(
    live.identity,
    async () => undefined,
  );
  const setStatus = async (
    organizationId: string,
    status: 'active' | 'suspended',
  ) =>
    await statusWriter.setOrganizationStatus({
      organizationId,
      actorUsername: live.actor,
      status,
      requestId: `req_${ulid()}`,
      occurredAt: new Date(),
    });
  const suspended = organizations['suspended'];
  const withdrawn = organizations['withdrawn'];
  if (suspended === undefined || withdrawn === undefined)
    throw new Error('status cases missing');
  await setStatus(suspended.id, 'suspended');
  await setStatus(withdrawn.id, 'suspended');
  await setStatus(withdrawn.id, 'active');
  await recordIds(live);
}

export const organizationRehearsalGroup: RehearsalGroup = {
  sensitiveValues: () =>
    Object.values(state.organizations).flatMap((value) => [
      value.revokedKey.raw,
      value.revokedKey.hash,
      value.accessKey.raw,
      value.accessKey.hash,
      value.removedUser.username,
      value.demotedAdmin.username,
      value.transferredUser.username,
      state.transferTargetAfterClone.username,
    ]),
  async seed(live) {
    const names = [
      ['keyRevoked', {}],
      ['memberRemoved', { removed: true }],
      ['adminDemoted', { demoted: true }],
      ['ownerTransfer', { transferred: true }],
      ['unavailableTransfer', {}],
      ['suspended', {}],
      ['withdrawn', {}],
      ['untouched', { removed: true, demoted: true }],
    ] as const;
    for (const [name, roles] of names) {
      state.organizations[name] = await seedCase(live, name, roles);
    }
    state.heldOrganizationId = `org_rehearsal_held_${ulid()}`;
    await insertOrganization(live, state.heldOrganizationId);
    await new PostgresOrganizationStatusRepository(
      live.identity,
      async () => undefined,
    ).setOrganizationStatus({
      organizationId: state.heldOrganizationId,
      actorUsername: live.actor,
      status: 'suspended',
      requestId: `req_${ulid()}`,
      occurredAt: new Date('2026-12-20T08:30:00.000Z'),
    });
  },
  async perform(live) {
    await performOrganizationActs(live);
  },
  async observe(restored) {
    return await observeGroup(restored);
  },
};
