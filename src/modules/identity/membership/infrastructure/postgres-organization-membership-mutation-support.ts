import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { tryLockNonClosedUserAccount } from '@/modules/auth/public/user-account-status';
import {
  type MembershipMutationAuditDraft,
  redactUnavailableMembershipAuditTarget,
} from '@/modules/identity/audit/public/organization-audit-event';
import {
  forbidden,
  organizationSuspensionClosesSurface,
} from '@/modules/identity/membership/application/organization-membership.authorization';
import {
  ORGANIZATION_MEMBERSHIP_ROUTE_DENIAL,
  ORGANIZATION_MEMBERSHIP_TARGET_REFUSAL,
  type OrganizationMembershipMutationAction,
  authorizeOrganizationMembershipMutation,
  hasOrganizationMembershipRouteAuthority,
} from '@/modules/identity/membership/application/organization-membership.mutation-policy';
import type {
  OrganizationMembershipMutationInput,
  OrganizationMembershipMutationResult,
} from '@/modules/identity/membership/application/organization-membership.port';
import {
  type OrganizationContextPolicy,
  isOrganizationContextAllowed,
} from '@/modules/identity/shared/application/organization-context-policy';
import {
  identityStoreError,
  identityStoreUnavailable,
  invalidIdentityData,
  organizationStatusValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import {
  auditStamp,
  recordOrganizationAuditDenial,
} from '@/modules/identity/shared/infrastructure/organization-audit-event.store';
import {
  type IdentityRepositoryClient,
  identityRows,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

import {
  type MutationMembershipRow,
  mapMutationMembershipRow,
  notFound,
  ownerCount,
} from './postgres-organization-membership-mutation-mapping';
import {
  COUNT_ACTIVE_OWNERS_SQL,
  LOCK_MEMBERSHIPS_FOR_MUTATION_SQL,
  LOCK_ORGANIZATION_FOR_MUTATION_SQL,
} from './postgres-organization-membership-mutation-sql';

type IdentitySqlClient = Parameters<typeof identityRows>[0];

type MembershipMutationDecision =
  | ReturnType<typeof authorizeOrganizationMembershipMutation>
  | undefined;

function validateMutationInput(
  input: OrganizationMembershipMutationInput,
  organizationContextPolicy: OrganizationContextPolicy,
): void {
  if (
    input.context.userId !== input.userId ||
    !isOrganizationContextAllowed(input.context, organizationContextPolicy) ||
    input.userId.trim().length === 0 ||
    input.organizationId.trim().length === 0 ||
    input.username.trim().length === 0
  ) {
    throw identityStoreError(
      'Identity organization membership input is invalid',
    );
  }
}

export async function lockMutationContext(
  transaction: IdentitySqlClient,
  input: OrganizationMembershipMutationInput,
  routeDenial: string,
): Promise<{
  readonly caller: MutationMembershipRow;
  readonly target: MutationMembershipRow | undefined;
}> {
  const organizationRows = await identityRows(
    transaction,
    LOCK_ORGANIZATION_FOR_MUTATION_SQL,
    [input.organizationId],
    { id: 'pg/text@1', status: 'pg/text@1' },
  );
  const organization = organizationRows[0];
  if (!isRecord(organization)) throw forbidden(routeDenial);

  const organizationId = stringValue(organization, 'id');
  const organizationStatus = organizationStatusValue(organization, 'status');
  if (
    organizationId !== input.organizationId ||
    organizationStatus === undefined
  ) {
    throw invalidIdentityData();
  }
  if (organizationSuspensionClosesSurface(organizationStatus)) {
    throw forbidden(routeDenial);
  }

  const membershipRows = await identityRows(
    transaction,
    LOCK_MEMBERSHIPS_FOR_MUTATION_SQL,
    [input.organizationId, input.userId, input.username],
    {
      organization_id: 'pg/text@1',
      user_account_id: 'pg/text@1',
      username: 'pg/text@1',
      role: 'pg/text@1',
      membership_status: 'pg/text@1',
    },
  );
  const memberships = membershipRows.map((value) => {
    const membership = mapMutationMembershipRow(value);
    if (membership === undefined) {
      throw invalidIdentityData();
    }
    return membership;
  });
  const caller = memberships.find(
    (membership) => membership.userId === input.userId,
  );
  if (
    caller === undefined ||
    caller.organizationId !== input.organizationId ||
    caller.userId !== input.userId ||
    caller.status !== 'active'
  ) {
    throw forbidden(routeDenial);
  }

  return {
    caller,
    target: memberships.find(
      (membership) => membership.username === input.username,
    ),
  };
}

export function mutationDecision(
  action: OrganizationMembershipMutationAction,
  caller: MutationMembershipRow,
  target: MutationMembershipRow | undefined,
): MembershipMutationDecision {
  if (target === undefined) return undefined;
  return authorizeOrganizationMembershipMutation({
    action,
    callerUserId: caller.userId,
    callerRole: caller.role,
    targetUserId: target.userId,
    targetRole: target.role,
    targetStatus: target.status,
  });
}

export function requireAuthorizedMutationTarget(
  action: OrganizationMembershipMutationAction,
  caller: MutationMembershipRow,
  target: MutationMembershipRow | undefined,
  decision: MembershipMutationDecision,
): MutationMembershipRow {
  // The caller captures a real target refusal before this route denial wins.
  if (
    !hasOrganizationMembershipRouteAuthority({
      action,
      callerRole: caller.role,
      targetIsCaller: target?.userId === caller.userId,
    })
  ) {
    throw forbidden(ORGANIZATION_MEMBERSHIP_ROUTE_DENIAL[action]);
  }
  if (target === undefined || decision === undefined) {
    throw notFound();
  }
  if (decision.kind === 'forbidden') {
    throw forbidden(ORGANIZATION_MEMBERSHIP_TARGET_REFUSAL[action]);
  }
  if (decision.kind === 'target_unavailable') {
    throw notFound();
  }
  return target;
}

export async function isLastActiveOwner(
  transaction: IdentitySqlClient,
  organizationId: string,
): Promise<boolean> {
  const ownerRows = await identityRows(
    transaction,
    COUNT_ACTIVE_OWNERS_SQL,
    [organizationId],
    { owner_count: 'pg/int4@1' },
  );
  const count = ownerCount(ownerRows[0]);
  if (count === undefined) {
    throw invalidIdentityData();
  }
  return count <= 1;
}

async function rethrowMutationFailure(
  client: IdentityRepositoryClient,
  stamp: ReturnType<typeof auditStamp>,
  refused: MembershipMutationAuditDraft | undefined,
  error: unknown,
): Promise<never> {
  // Denial audit follows rollback; a write failure cannot replace the refusal.
  if (refused !== undefined) {
    await recordOrganizationAuditDenial(
      client,
      stamp,
      refused,
      async (transaction) => {
        // If a concurrent writer holds the row, append evidence without its label.
        const targetAvailable = await tryLockNonClosedUserAccount(
          transaction,
          refused.targetUserAccountId,
        );
        return redactUnavailableMembershipAuditTarget(refused, targetAvailable);
      },
    );
  }
  if (error instanceof AppError) throw error;
  throw identityStoreUnavailable(error);
}

export function prepareMembershipMutation(
  client: IdentityRepositoryClient,
  input: OrganizationMembershipMutationInput,
  organizationContextPolicy: OrganizationContextPolicy,
): {
  readonly stamp: ReturnType<typeof auditStamp>;
  readonly refuse: (draft: MembershipMutationAuditDraft) => void;
  readonly rethrow: (error: unknown) => Promise<never>;
} {
  validateMutationInput(input, organizationContextPolicy);
  const stamp = auditStamp(input, input.userId, input.context.receivedAt);
  let refused: MembershipMutationAuditDraft | undefined;

  return {
    stamp,
    refuse: (draft) => {
      refused = draft;
    },
    rethrow: async (error) =>
      rethrowMutationFailure(client, stamp, refused, error),
  };
}

interface AuthorizedMutation {
  readonly transaction: IdentitySqlClient;
  readonly caller: MutationMembershipRow;
  readonly target: MutationMembershipRow;
  readonly stamp: ReturnType<typeof auditStamp>;
  readonly refuse: (draft: MembershipMutationAuditDraft) => void;
}

/**
 * The skeleton every Membership mutation shares: validate, open the
 * transaction, lock the Organization and Memberships, decide, record the
 * refusal audit a forbidden target earns, and refuse in the one order the
 * route promises. `run` receives an authorized target and does the write.
 */
export async function runAuthorizedMutation(
  client: IdentityRepositoryClient,
  input: OrganizationMembershipMutationInput,
  action: OrganizationMembershipMutationAction,
  forbiddenDraft: (
    target: MutationMembershipRow,
  ) => MembershipMutationAuditDraft,
  run: (
    context: AuthorizedMutation,
  ) => Promise<OrganizationMembershipMutationResult>,
): Promise<OrganizationMembershipMutationResult> {
  const mutation = prepareMembershipMutation(client, input, {
    kind: 'required',
    organizationId: input.organizationId,
  });
  try {
    return await identityTransaction(
      client,
      input.organizationId,
      async (transaction) => {
        const { caller, target } = await lockMutationContext(
          transaction,
          input,
          ORGANIZATION_MEMBERSHIP_ROUTE_DENIAL[action],
        );
        const decision = mutationDecision(action, caller, target);
        if (target !== undefined && decision?.kind === 'forbidden') {
          mutation.refuse(forbiddenDraft(target));
        }
        const authorizedTarget = requireAuthorizedMutationTarget(
          action,
          caller,
          target,
          decision,
        );
        return run({
          transaction,
          caller,
          target: authorizedTarget,
          stamp: mutation.stamp,
          refuse: mutation.refuse,
        });
      },
    );
  } catch (error) {
    return mutation.rethrow(error);
  }
}
