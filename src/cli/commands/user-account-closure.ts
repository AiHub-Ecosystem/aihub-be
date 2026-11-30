import { createOperatorAuthClient } from '@/cli/clients/operator-auth-client';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import { createOperatorUserAccountClosureRepository } from '@/modules/auth/public/user-account-status';
import type {
  CloseUserAccountResult,
  UserAccountClosurePort,
  UserAccountClosureReason,
} from '@/modules/auth/shared/application/user-account-closure.port';
import type { RevokedSessionsCount } from '@/modules/auth/shared/application/user-account-status.port';
import { releaseClosingAccountMemberships } from '@/modules/identity/membership/infrastructure/postgres-account-closure-memberships';

export interface CloseUserAccountCliInput {
  readonly databaseUrl: string;
  readonly user: string;
  readonly actorUsername: string;
  readonly reason: UserAccountClosureReason;
  readonly dryRun: boolean;
  readonly repository?: UserAccountClosurePort;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export type CloseUserAccountCliOutcome = CloseUserAccountResult['kind'];

function sessions(counts: RevokedSessionsCount): string {
  return `${counts.refreshTokens} refresh sessions, ${counts.webSessions} web sessions, ${counts.verificationTokens} verification tokens, and ${counts.passwordResetTokens} password reset tokens`;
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
    case 'closed':
      emit(
        `Closed User Account ${result.username} (${result.userId}): revoked ${sessions(result.revokedSessions)}, and disabled ${result.disabledMemberships} memberships; recorded as ${context.requestId}.`,
      );
      break;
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
