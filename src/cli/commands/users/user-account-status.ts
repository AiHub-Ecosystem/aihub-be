import process from 'node:process';
import { createOperatorAuthClient } from '@/cli/clients/operator/operator-auth-client';
import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime/runtime-secret-provider';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import { internalError } from '@/common/errors/app-error';
import { postgresTimeoutKind } from '@/common/postgres/postgres-timeout-error';
import {
  type IssuedOpaqueToken,
  OPAQUE_TOKEN_BINDINGS,
  opaqueTokenIssuer,
} from '@/common/security/opaque-token-issuer';
import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import { createOperatorEmailOutbox } from '@/modules/auth/public/email-outbox';
import { createOperatorUserAccountStatusRepository } from '@/modules/auth/public/user-account-status';
import type {
  DisableUserAccountResult,
  InvalidateAllOneTimeTokensResult,
  ReopenVerificationResult,
  RestoreUserAccountResult,
  RevokeAllRefreshSessionsResult,
  UnprovenActiveAccountsResult,
  UserAccountStatusLookupFailure,
  UserAccountStatusPort,
} from '@/modules/auth/shared/application/user-account-status.port';
import { invalidateAllInvitations } from '@/modules/identity/invitations/infrastructure/postgres-invitation-credentials';

interface OperatorStatusCommandInput {
  readonly databaseUrl: string;
  readonly actorUsername: string;
  readonly repository?: UserAccountStatusPort;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

/**
 * The two lookup refusals every User Account status command answers the same
 * way: the named account does not exist, or the named actor is not active.
 * The caller narrows its own result union before calling, so each command
 * keeps its own remaining result kinds.
 */
function emitLookupFailure(
  result: UserAccountStatusLookupFailure,
  input: { readonly user: string; readonly actorUsername: string },
  emit: (line: string) => void,
): UserAccountStatusLookupFailure['kind'] {
  if (result.kind === 'user_not_found') {
    emit(`User Account ${input.user} was not found.`);
    return result.kind;
  }
  emit(`${input.actorUsername} is not an active AIHUB User Account.`);
  return result.kind;
}

/**
 * Runs one User Account status mutation with the operator request context
 * every command shares: a fresh request id and the command's clock. The
 * caller supplies only the repository call, so the context wiring is stated
 * once instead of in each command.
 */
async function runStatusMutation<Result>(
  repository: UserAccountStatusPort,
  input: {
    readonly user: string;
    readonly actorUsername: string;
    readonly now?: () => Date;
  },
  mutate: (
    repository: UserAccountStatusPort,
    target: {
      readonly user: string;
      readonly actorUsername: string;
      readonly requestId: string;
      readonly occurredAt: Date;
    },
  ) => Promise<Result>,
): Promise<{ readonly result: Result; readonly requestId: string }> {
  const execution = await runOperatorCommand(
    repository,
    input.now,
    async (context) =>
      mutate(repository, {
        user: input.user,
        actorUsername: input.actorUsername,
        requestId: context.requestId,
        occurredAt: context.occurredAt,
      }),
  );
  return {
    result: execution.result,
    requestId: execution.context.requestId,
  };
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
        invalidateAllInvitations,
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
  const { result, requestId } = await runStatusMutation(
    repository,
    input,
    async (repo, target) => repo.disableUserAccount(target),
  );

  if (result.kind === 'user_not_found' || result.kind === 'actor_invalid') {
    return emitLookupFailure(result, input, emit);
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
  const { result, requestId } = await runStatusMutation(
    repository,
    input,
    async (repo, target) => repo.restoreUserAccount(target),
  );

  if (result.kind === 'user_not_found' || result.kind === 'actor_invalid') {
    return emitLookupFailure(result, input, emit);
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
  /**
   * Whether accepting the token needs the registration password (ADR-0123).
   * Defaults to `AIHUB_EMAIL_VERIFICATION_REQUIRES_PASSWORD`, like registration
   * and resend, so recovery cannot hand out a weaker credential than they do.
   */
  readonly requiresPassword?: boolean;
  readonly repository?: UserAccountStatusPort;
  readonly emailOutbox?: EmailOutboxPort;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export type ReopenVerificationCliOutcome = ReopenVerificationResult['kind'];

/**
 * Opens the client, binds the Email Outbox the recovery needs, and runs the
 * repository in one operator context. Unlike the other status commands, this
 * one queues an email, so its composition takes the outbox secrets.
 */
async function prepareRecoveryCommand(
  input: ReopenVerificationCliInput,
): Promise<{
  readonly repository: UserAccountStatusPort;
  readonly emailOutbox: EmailOutboxPort;
  readonly emit: (line: string) => void;
}> {
  const emit = input.emit ?? console.log;
  if (input.repository !== undefined) {
    if (input.emailOutbox === undefined) {
      throw internalError('Verification recovery requires an Email Outbox');
    }
    return {
      repository: input.repository,
      emailOutbox: input.emailOutbox,
      emit,
    };
  }

  const prisma = await createOperatorAuthClient(input.databaseUrl);
  const emailOutbox =
    input.emailOutbox ??
    createOperatorEmailOutbox(
      prisma,
      createCliRuntimeSecretProvider().getSnapshot().emailOutbox,
    );
  return {
    emit,
    emailOutbox,
    repository: createOperatorUserAccountStatusRepository(
      prisma,
      invalidateAllInvitations,
    ),
  };
}

/**
 * ADR-0272 recovery for a disabled account with no Email Verification Proof.
 * The token is minted here; the repository reopens the account and queues its
 * email in one transaction.
 */
export async function runReopenVerificationCommand(
  input: ReopenVerificationCliInput,
): Promise<ReopenVerificationCliOutcome> {
  const { repository, emailOutbox, emit } = await prepareRecoveryCommand(input);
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
    async ({ requestId, occurredAt }) =>
      // The same backlog gate registration and resend run: a 24-hour
      // credential is not queued into an already congested outbox.
      emailOutbox.withAdmission('verification_email', async () => {
        const token = tokenIssuer.issue(occurredAt);
        return repository.reopenVerification(
          {
            user: input.user,
            actorUsername: input.actorUsername,
            requestId,
            occurredAt,
            token,
            requiresPassword:
              input.requiresPassword ??
              process.env['AIHUB_EMAIL_VERIFICATION_REQUIRES_PASSWORD'] ===
                'true',
          },
          emailOutbox,
        );
      }),
  );
  const { result, context } = execution;
  const requestId = context.requestId;

  if (result.kind === 'user_not_found' || result.kind === 'actor_invalid') {
    return emitLookupFailure(result, input, emit);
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
  if (result.kind === 'identity_missing') {
    emit(
      `User Account ${result.username} (${result.userId}) has no password identity to send a verification email to; nothing was recorded.`,
    );
    return result.kind;
  }
  if (result.kind === 'email_suppressed') {
    emit(
      `The recipient's email budget refused a new verification email for User Account ${result.username} (${result.userId}); nothing was recorded.`,
    );
    return result.kind;
  }

  emit(
    `Reopened verification for User Account ${result.username} (${result.userId}): it is pending_verification again and a new verification email was queued; recorded as ${requestId}.`,
  );
  return result.kind;
}

export interface VerificationReportCliInput {
  readonly databaseUrl: string;
  readonly actorUsername: string;
  readonly limit?: number;
  readonly repository?: UserAccountStatusPort;
  readonly emit?: (line: string) => void;
}

export type VerificationReportCliOutcome = UnprovenActiveAccountsResult['kind'];

/** The default page size; the report is bounded like every operator listing. */
const VERIFICATION_REPORT_LIMIT = 200;

/**
 * Read-only report of the accounts an old restore left active without proof
 * (ADR-0272). It prints only the opaque id and the public username.
 */
export async function runVerificationReportCommand(
  input: VerificationReportCliInput,
): Promise<VerificationReportCliOutcome> {
  const { repository, emit } = await prepareStatusCommand(input);
  const execution = await runOperatorCommand(repository, undefined, async () =>
    repository.listUnprovenActiveAccounts({
      actorUsername: input.actorUsername,
      limit: input.limit ?? VERIFICATION_REPORT_LIMIT,
    }),
  );
  const { result } = execution;

  if (result.kind === 'actor_invalid') {
    emit(`${input.actorUsername} is not an active AIHUB User Account.`);
    return result.kind;
  }
  if (result.accounts.length === 0) {
    emit('No active User Account is missing Email Verification Proof.');
    return result.kind;
  }
  emit(
    `${result.accounts.length} active User Accounts hold no Email Verification Proof:`,
  );
  for (const account of result.accounts) {
    emit(`${account.userId} ${account.username}`);
  }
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
