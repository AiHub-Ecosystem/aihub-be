import { createOperatorAuthClient } from '@/cli/clients/operator/operator-auth-client';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import { postgresTimeoutKind } from '@/common/postgres/postgres-timeout-error';
import {
  type IssuedOpaqueToken,
  OPAQUE_TOKEN_BINDINGS,
  opaqueTokenIssuer,
} from '@/common/security/opaque-token-issuer';
import { createOperatorUserAccountStatusRepository } from '@/modules/auth/public/user-account-status';
import type {
  DisableUserAccountResult,
  InvalidateAllOneTimeTokensResult,
  ReopenVerificationResult,
  RestoreUserAccountResult,
  RevokeAllRefreshSessionsResult,
  UserAccountStatusPort,
} from '@/modules/auth/shared/application/user-account-status.port';

interface OperatorStatusCommandInput {
  readonly databaseUrl: string;
  readonly actorUsername: string;
  readonly repository?: UserAccountStatusPort;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

/** One way to open the Auth client and choose where operator output goes. */
async function prepareStatusCommand(
  input: OperatorStatusCommandInput,
): Promise<{
  readonly repository: UserAccountStatusPort;
  readonly emit: (line: string) => void;
}> {
  return {
    emit: input.emit ?? console.log,
    repository:
      input.repository ??
      createOperatorUserAccountStatusRepository(
        await createOperatorAuthClient(input.databaseUrl),
      ),
  };
}

export interface DisableUserAccountCliInput {
  readonly databaseUrl: string;
  readonly user: string;
  readonly actorUsername: string;
  readonly repository?: UserAccountStatusPort;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export type DisableUserAccountCliOutcome = DisableUserAccountResult['kind'];

export async function runDisableUserAccountCommand(
  input: DisableUserAccountCliInput,
): Promise<DisableUserAccountCliOutcome> {
  const { repository, emit } = await prepareStatusCommand(input);
  const execution = await runOperatorCommand(
    repository,
    input.now,
    async ({ requestId, occurredAt }) =>
      repository.disableUserAccount({
        user: input.user,
        actorUsername: input.actorUsername,
        requestId,
        occurredAt,
      }),
  );
  const { result, context } = execution;
  const requestId = context.requestId;

  if (result.kind === 'user_not_found') {
    emit(`User Account ${input.user} was not found.`);
    return result.kind;
  }
  if (result.kind === 'actor_invalid') {
    emit(`${input.actorUsername} is not an active AIHUB User Account.`);
    return result.kind;
  }

  if (result.kind === 'unchanged') {
    emit(
      `User Account ${result.username} (${result.userId}) is already disabled; nothing was recorded.`,
    );
    return result.kind;
  }
  if (result.kind === 'account_closed') {
    emit(
      `User Account ${result.username} (${result.userId}) is closed and cannot be disabled; nothing was recorded.`,
    );
    return result.kind;
  }

  const {
    refreshTokens,
    webSessions,
    verificationTokens,
    passwordResetTokens,
    verificationSignIns,
  } = result.revokedSessions;
  emit(
    `Disabled User Account ${result.username} (${result.userId}) and revoked ${refreshTokens} refresh sessions, ${webSessions} web sessions, ${verificationTokens} verification tokens, ${passwordResetTokens} password reset tokens, and ${verificationSignIns} verification sign-ins; recorded as ${requestId}.`,
  );
  return result.kind;
}

export interface RestoreUserAccountCliInput {
  readonly databaseUrl: string;
  readonly user: string;
  readonly actorUsername: string;
  readonly repository?: UserAccountStatusPort;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export type RestoreUserAccountCliOutcome = RestoreUserAccountResult['kind'];

export async function runRestoreUserAccountCommand(
  input: RestoreUserAccountCliInput,
): Promise<RestoreUserAccountCliOutcome> {
  const { repository, emit } = await prepareStatusCommand(input);
  const execution = await runOperatorCommand(
    repository,
    input.now,
    async ({ requestId, occurredAt }) =>
      repository.restoreUserAccount({
        user: input.user,
        actorUsername: input.actorUsername,
        requestId,
        occurredAt,
      }),
  );
  const { result, context } = execution;
  const requestId = context.requestId;

  if (result.kind === 'user_not_found') {
    emit(`User Account ${input.user} was not found.`);
    return result.kind;
  }
  if (result.kind === 'actor_invalid') {
    emit(`${input.actorUsername} is not an active AIHUB User Account.`);
    return result.kind;
  }

  if (result.kind === 'unchanged') {
    emit(
      `User Account ${result.username} (${result.userId}) is already active; nothing was recorded.`,
    );
    return result.kind;
  }
  if (result.kind === 'not_disabled') {
    emit(
      `User Account ${result.username} (${result.userId}) is ${result.status}, not disabled, and cannot be restored; nothing was recorded.`,
    );
    return result.kind;
  }
  if (result.kind === 'unverified') {
    emit(
      `User Account ${result.username} (${result.userId}) has no Email Verification Proof and cannot be restored to active; nothing was recorded. Run user:resend-verification.`,
    );
    return result.kind;
  }

  emit(
    `Restored User Account ${result.username} (${result.userId}) to active without restoring revoked sessions, and cancelled ${result.verificationSignIns} verification sign-ins; recorded as ${requestId}.`,
  );
  return result.kind;
}

export interface ReopenVerificationCliInput {
  readonly databaseUrl: string;
  readonly user: string;
  readonly actorUsername: string;
  /** Mints the replacement Verification Token; defaults to the runtime's opaque issuer. */
  readonly issueToken?: (now: Date) => IssuedOpaqueToken;
  readonly repository?: UserAccountStatusPort;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export type ReopenVerificationCliOutcome = ReopenVerificationResult['kind'];

/**
 * ADR-0272 recovery for a disabled account with no Email Verification Proof.
 * The token is minted here; the repository reopens the account and queues its
 * email in one transaction.
 */
export async function runReopenVerificationCommand(
  input: ReopenVerificationCliInput,
): Promise<ReopenVerificationCliOutcome> {
  const { repository, emit } = await prepareStatusCommand(input);
  const tokenIssuer =
    input.issueToken === undefined
      ? opaqueTokenIssuer(
          OPAQUE_TOKEN_BINDINGS.verification.prefix,
          OPAQUE_TOKEN_BINDINGS.verification.ttlMs,
        )
      : { issue: input.issueToken };
  const execution = await runOperatorCommand(
    repository,
    input.now,
    async ({ requestId, occurredAt }) => {
      const token = tokenIssuer.issue(occurredAt);
      return repository.reopenVerification({
        user: input.user,
        actorUsername: input.actorUsername,
        requestId,
        occurredAt,
        tokenId: token.id,
        tokenHash: token.hash,
        tokenRaw: token.raw,
        tokenExpiresAt: token.expiresAt,
      });
    },
  );
  const { result, context } = execution;
  const requestId = context.requestId;

  if (result.kind === 'user_not_found') {
    emit(`User Account ${input.user} was not found.`);
    return result.kind;
  }
  if (result.kind === 'actor_invalid') {
    emit(`${input.actorUsername} is not an active AIHUB User Account.`);
    return result.kind;
  }
  if (result.kind === 'already_verified') {
    emit(
      `User Account ${result.username} (${result.userId}) already holds Email Verification Proof; use user:restore. Nothing was recorded.`,
    );
    return result.kind;
  }
  if (result.kind === 'not_disabled') {
    emit(
      `User Account ${result.username} (${result.userId}) is ${result.status}, not disabled, and cannot be reopened for verification; nothing was recorded.`,
    );
    return result.kind;
  }

  emit(
    `Reopened verification for User Account ${result.username} (${result.userId}): it is pending_verification again and a new verification email was queued; recorded as ${requestId}.`,
  );
  return result.kind;
}

export interface RevokeAllRefreshSessionsCliInput {
  readonly databaseUrl: string;
  readonly actorUsername: string;
  readonly repository?: UserAccountStatusPort;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export type RevokeAllRefreshSessionsCliOutcome =
  RevokeAllRefreshSessionsResult['kind'];

export async function runRevokeAllRefreshSessionsCommand(
  input: RevokeAllRefreshSessionsCliInput,
): Promise<RevokeAllRefreshSessionsCliOutcome> {
  const { repository, emit } = await prepareStatusCommand(input);
  const execution = await runOperatorCommand(
    repository,
    input.now,
    async ({ requestId, occurredAt }) =>
      repository
        .revokeAllRefreshSessions({
          actorUsername: input.actorUsername,
          requestId,
          occurredAt,
        })
        .catch(explainRevocationTimeout),
  );
  const { result, context } = execution;
  const requestId = context.requestId;

  if (result.kind === 'actor_invalid') {
    emit(`${input.actorUsername} is not an active AIHUB User Account.`);
    return result.kind;
  }

  emit(
    `Revoked ${result.revokedCount} refresh sessions and ${result.webSessionCount} web sessions across all accounts; recorded as ${requestId}.`,
  );
  return result.kind;
}

export interface InvalidateAllOneTimeTokensCliInput {
  readonly databaseUrl: string;
  readonly actorUsername: string;
  readonly repository?: UserAccountStatusPort;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export type InvalidateAllOneTimeTokensCliOutcome =
  InvalidateAllOneTimeTokensResult['kind'];

/** ADR-0263 decision 5 blanket reset of every outstanding one-time token. */
export async function runInvalidateAllOneTimeTokensCommand(
  input: InvalidateAllOneTimeTokensCliInput,
): Promise<InvalidateAllOneTimeTokensCliOutcome> {
  const { repository, emit } = await prepareStatusCommand(input);
  const execution = await runOperatorCommand(
    repository,
    input.now,
    async ({ requestId, occurredAt }) =>
      repository.invalidateAllOneTimeTokens({
        actorUsername: input.actorUsername,
        requestId,
        occurredAt,
      }),
  );
  const { result, context } = execution;
  const requestId = context.requestId;

  if (result.kind === 'actor_invalid') {
    emit(`${input.actorUsername} is not an active AIHUB User Account.`);
    return result.kind;
  }

  emit(
    `Invalidated ${result.passwordResetTokens} password reset tokens, ${result.verificationTokens} verification tokens, and ${result.invitations} invitations; recorded as ${requestId}.`,
  );
  return result.kind;
}

/**
 * A timeout aborts the revocation transaction, so nothing was revoked or
 * audited; the operator reruns rather than trusting a partial pass (ADR-0217).
 */
function explainRevocationTimeout(error: unknown): never {
  const timeout = postgresTimeoutKind(error);
  if (timeout === undefined) throw error;
  throw new Error(
    `No refresh session was revoked and nothing was recorded: the database ${timeout} ended the command before it committed. Rerun session:revoke-all-refresh.`,
    { cause: error },
  ); // app-error-check: allow cli.mjs prints this operator message; no HTTP code applies.
}
