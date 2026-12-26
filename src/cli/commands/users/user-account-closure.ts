import process from 'node:process';
import { createOperatorAuthClient } from '@/cli/clients/operator/operator-auth-client';
import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime/runtime-secret-provider';
import { createCliAvatarStorage } from '@/cli/clients/storage/avatar-storage';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import { internalError } from '@/common/errors/app-error';
import {
  createOperatorUserAccountClosureRepository,
  createUserAccountErasure,
  createUserAccountErasureStatusReader,
} from '@/modules/auth/public/user-account-status';
import type {
  CloseUserAccountResult,
  UserAccountClosurePort,
  UserAccountClosureReason,
} from '@/modules/auth/shared/application/user-account-closure.port';
import type {
  EraseUserAccountPort,
  UserAccountErasureResult,
  UserAccountErasureStatusReader,
} from '@/modules/auth/shared/application/user-account-erasure.port';
import type { RevokedSessionsCount } from '@/modules/auth/shared/application/user-account-status.port';
import {
  avatarBucketFor,
  createOperatorAvatarErasure,
} from '@/modules/avatar/public/avatar-erasure';
import { redactAccountAudit } from '@/modules/identity/audit/infrastructure/postgres-account-audit-redaction';
import {
  eraseAccountInvitations,
  findInvitationCredentials,
  lockInvitationRecipient,
} from '@/modules/identity/invitations/infrastructure/postgres-invitation-erasure';
import { releaseClosingAccountMemberships } from '@/modules/identity/membership/infrastructure/postgres-account-closure-memberships';

export interface CloseUserAccountCliInput {
  readonly databaseUrl: string;
  readonly runtimeScope?: string;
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

export interface ErasureCreationInput {
  readonly databaseUrl: string;
  readonly runtimeScope?: string;
  readonly client?: Awaited<ReturnType<typeof createOperatorAuthClient>>;
}

export interface EraseUserAccountCliInput extends ErasureCreationInput {
  readonly userAccountId: string;
  readonly erasureRepository?: EraseUserAccountPort;
  readonly emit?: (line: string) => void;
}

export function userAccountErasureScope(runtimeScope: string): {
  runtime_scope: 'production' | 'sandbox';
  bucket: string;
} {
  if (
    (runtimeScope !== 'production' && runtimeScope !== 'sandbox') ||
    process.env['AIHUB_RUNTIME_DATABASE_SCOPE']?.trim() !== runtimeScope
  ) {
    throw internalError(
      'Account erasure requires a matching explicit runtime scope',
    );
  }
  const bucket = avatarBucketFor(
    runtimeScope,
    process.env['SEAWEEDFS_USER_ASSET_BUCKET'],
  );
  if (bucket === undefined) {
    throw internalError(
      'Account erasure Avatar bucket does not match runtime scope',
    );
  }
  return { runtime_scope: runtimeScope, bucket };
}

export async function createErasure(input: ErasureCreationInput): Promise<{
  repository: EraseUserAccountPort;
  statusReader: UserAccountErasureStatusReader;
  storage: ReturnType<typeof createCliAvatarStorage>;
}> {
  userAccountErasureScope(input.runtimeScope ?? '');
  const secrets = createCliRuntimeSecretProvider().getSnapshot();
  if (secrets.seaweedfs === undefined) {
    throw internalError('Account erasure requires Avatar storage credentials');
  }
  const storage = createCliAvatarStorage();
  try {
    const client =
      input.client ??
      (await createOperatorAuthClient(input.databaseUrl, 'runtime'));
    const repository = createUserAccountErasure(
      client,
      () => secrets.emailOutbox,
      {
        lockInvitationRecipient,
        findInvitationCredentials,
        redactAccountAudit,
        eraseAccountInvitations,
      },
      async (userId) =>
        createOperatorAvatarErasure(client, storage).erase(userId),
    );
    return {
      repository,
      statusReader: createUserAccountErasureStatusReader(client),
      storage,
    };
  } catch (error) {
    await storage.close();
    throw error;
  }
}

export async function runEraseUserAccountCommand(
  input: EraseUserAccountCliInput,
): Promise<UserAccountErasureResult['kind']> {
  const emit = input.emit ?? console.log;
  const { repository, storage } =
    input.erasureRepository === undefined
      ? await createErasure(input)
      : { repository: input.erasureRepository, storage: undefined };
  const { result } = await runOperatorCommand(
    repository,
    undefined,
    async () => repository.erase(input.userAccountId),
    storage,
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

export interface ErasureStatusCliInput {
  readonly databaseUrl: string;
  readonly userAccountId: string;
  readonly statusReader?: UserAccountErasureStatusReader;
  readonly emit?: (line: string) => void;
}

/**
 * Read-only inspection (`user:erasure-status`, #2310). Prints durable
 * workflow progress only: no email, username, claim or evidence payload.
 * No keyring or storage client is wired here.
 */
export async function runErasureStatusCommand(
  input: ErasureStatusCliInput,
): Promise<'found' | 'not_found'> {
  const emit = input.emit ?? console.log;
  const reader =
    input.statusReader ??
    createUserAccountErasureStatusReader(
      await createOperatorAuthClient(input.databaseUrl, 'runtime'),
    );
  const { result } = await runOperatorCommand(reader, undefined, async () =>
    reader.readStatus(input.userAccountId),
  );
  if (result === undefined) {
    emit(`No erasure workflow for ${input.userAccountId}.`);
    return 'not_found';
  }
  emit(
    `operation_id=${result.operationId} status=${result.status} created_at=${result.createdAt.toISOString()} updated_at=${result.updatedAt.toISOString()} completed_at=${result.completedAt?.toISOString() ?? '-'}`,
  );
  for (const step of result.steps) {
    emit(
      `step_name=${step.stepName} status=${step.status} attempts=${step.attempts} last_error_code=${step.lastErrorCode ?? '-'} updated_at=${step.updatedAt.toISOString()} lease=${step.lease}`,
    );
  }
  return 'found';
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
    async ({ requestId, occurredAt }) =>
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
