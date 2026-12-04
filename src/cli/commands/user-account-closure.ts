import process from 'node:process';
import { createCliAvatarStorage } from '@/cli/clients/avatar-storage';
import { createOperatorAuthClient } from '@/cli/clients/operator-auth-client';
import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime-secret-provider';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import {
  createOperatorUserAccountClosureRepository,
  createUserAccountErasure,
} from '@/modules/auth/public/user-account-status';
import type {
  CloseUserAccountResult,
  UserAccountClosurePort,
  UserAccountClosureReason,
} from '@/modules/auth/shared/application/user-account-closure.port';
import type {
  EraseUserAccountPort,
  UserAccountErasureResult,
} from '@/modules/auth/shared/application/user-account-erasure.port';
import type { RevokedSessionsCount } from '@/modules/auth/shared/application/user-account-status.port';
import { createOperatorAvatarErasure } from '@/modules/avatar/public/avatar-erasure';
import { redactAccountAudit } from '@/modules/identity/audit/infrastructure/postgres-account-audit-redaction';
import {
  eraseAccountInvitations,
  findInvitationCredentials,
  lockInvitationRecipient,
} from '@/modules/identity/invitations/infrastructure/postgres-invitation-erasure';
import { releaseClosingAccountMemberships } from '@/modules/identity/membership/infrastructure/postgres-account-closure-memberships';

export interface CloseUserAccountCliInput {
  readonly databaseUrl: string;
  readonly productionStorage?: boolean;
  readonly user: string;
  readonly actorUsername: string;
  readonly reason: UserAccountClosureReason;
  readonly dryRun: boolean;
  readonly repository?: UserAccountClosurePort;
  readonly erasureRepository?: EraseUserAccountPort;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export type CloseUserAccountCliOutcome =
  | CloseUserAccountResult['kind']
  | 'erasure_incomplete';

interface EraseUserAccountCliInput {
  readonly databaseUrl: string;
  readonly productionStorage?: boolean;
  readonly userAccountId: string;
  readonly erasureRepository?: EraseUserAccountPort;
  readonly emit?: (line: string) => void;
}

async function createErasure(
  input: EraseUserAccountCliInput,
): Promise<EraseUserAccountPort> {
  const client = await createOperatorAuthClient(input.databaseUrl);
  return createUserAccountErasure(
    client,
    () => createCliRuntimeSecretProvider().getSnapshot().emailOutbox,
    {
      lockInvitationRecipient,
      findInvitationCredentials,
      redactAccountAudit,
      eraseAccountInvitations,
    },
    async (userId) => {
      const scope =
        process.env['AIHUB_RUNTIME_DATABASE_SCOPE']?.trim() || 'production';
      if (input.productionStorage !== true || scope !== 'production')
        return 'failed';
      const storage = createCliAvatarStorage();
      try {
        return await createOperatorAvatarErasure(client, storage).erase(userId);
      } finally {
        await storage.close();
      }
    },
  );
}

export async function runEraseUserAccountCommand(
  input: EraseUserAccountCliInput,
): Promise<UserAccountErasureResult['kind']> {
  const emit = input.emit ?? console.log;
  const repository = input.erasureRepository ?? (await createErasure(input));
  const { result } = await runOperatorCommand(repository, undefined, () =>
    repository.erase(input.userAccountId),
  );
  switch (result.kind) {
    case 'not_found':
      emit(`User Account ${input.userAccountId} was not found.`);
      break;
    case 'not_closed':
      emit(
        `User Account ${input.userAccountId} must be closed before erasure.`,
      );
      break;
    case 'erased':
    case 'incomplete':
      emit(`Account erasure for ${input.userAccountId}:`);
      for (const [store, status] of Object.entries(result.stores))
        emit(`${store}: ${status}`);
      break;
  }
  return result.kind;
}

function sessions(counts: RevokedSessionsCount): string {
  return `${counts.refreshTokens} refresh sessions, ${counts.webSessions} web sessions, ${counts.verificationTokens} verification tokens, ${counts.passwordResetTokens} password reset tokens, and ${counts.verificationSignIns} verification sign-ins`;
}

/**
 * `user:close` (#650, ADR-0209, ADR-0210). The CLI is the composition root
 * that binds Identity's membership release into Auth's closure transaction.
 */
export async function runCloseUserAccountCommand(
  input: CloseUserAccountCliInput,
): Promise<CloseUserAccountCliOutcome> {
  const emit = input.emit ?? console.log;
  const repository =
    input.repository ??
    createOperatorUserAccountClosureRepository(
      await createOperatorAuthClient(input.databaseUrl),
      releaseClosingAccountMemberships,
    );
  const { result, context } = await runOperatorCommand(
    repository,
    input.now,
    ({ requestId, occurredAt }) =>
      repository.closeUserAccount({
        user: input.user,
        actorUsername: input.actorUsername,
        reason: input.reason,
        requestId,
        occurredAt,
        dryRun: input.dryRun,
      }),
  );

  switch (result.kind) {
    case 'closed': {
      emit(
        `Closed User Account ${result.username} (${result.userId}): revoked ${sessions(result.revokedSessions)}, and disabled ${result.disabledMemberships} memberships; recorded as ${context.requestId}.`,
      );
      try {
        const erased = await runEraseUserAccountCommand({
          ...input,
          userAccountId: result.userId,
        });
        return erased === 'erased' ? 'closed' : 'erasure_incomplete';
      } catch {
        emit(`Account erasure for ${result.userId} could not be confirmed.`);
        return 'erasure_incomplete';
      }
    }
    case 'would_close':
      emit(
        `Dry run: would close User Account ${result.username} (${result.userId}), revoking ${sessions(result.revokedSessions)}, and disabling ${result.disabledMemberships} memberships; nothing was changed.`,
      );
      break;
    case 'sole_owner':
      emit(
        `User Account ${result.username} (${result.userId}) is the only owner of ${result.organizations.map((organization) => `${organization.name} (${organization.id})`).join(', ')}; transfer ownership first. Nothing was changed.`,
      );
      break;
    case 'unchanged':
      emit(
        `User Account ${result.username} (${result.userId}) is already closed; nothing was recorded.`,
      );
      break;
    case 'actor_is_target':
      emit(
        'An operator cannot close their own User Account; nothing was changed.',
      );
      break;
    case 'user_not_found':
      emit(`User Account ${input.user} was not found.`);
      break;
    case 'actor_invalid':
      emit(`${input.actorUsername} is not an active AIHUB User Account.`);
      break;
  }
  return result.kind;
}
