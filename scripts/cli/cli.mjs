import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import process, { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';

import { avatarSweepExitCode } from './avatar-sweep-exit-code.cjs';

const IDENTITY_CONFIG_ALGORITHMS = new Set(['RS256', 'ES256']);
const MAX_ASSERTION_TTL_SECONDS = 3600;
const PRIVATE_JWK_MEMBERS = new Set([
  'd',
  'p',
  'q',
  'dp',
  'dq',
  'qi',
  'oth',
  'k',
]);

import {
  CliUsageError,
  booleanOption,
  environmentOption,
  environmentRequiredMessage,
  environmentValue,
  listOption,
  organizationTermsOptions,
  positiveIntegerOption,
  quotaOption,
  usageError,
} from './cli-options.cjs';
import { loadCliRunner } from './load-cli-runner.cjs';
import {
  COMMAND_OPTIONS,
  CONTROL_PLANE_COMMANDS,
  NATIVE_DRY_RUN_COMMANDS,
  acquireOperatorCliLock,
  classifyDatabase,
  effectiveMaintenanceTime,
  formatOperatorTarget,
  isMutatingCommand,
  previewOperatorMutation,
  requireControlPlaneDatabase,
  requireStorageDeployment,
  requireTargetConfirmation,
} from './operator-safety.cjs';

/** @typedef {Map<string, string>} CliOptions */
/** @typedef {'production' | 'sandbox' | 'test' | 'unknown'} OperatorDeployment */
/** @typedef {'DATABASE_URL' | 'CONTROL_PLANE_DATABASE_URL'} DatabaseUrlKey */
/** @typedef {{database: string; deployment: OperatorDeployment; host: string; port: number; databaseNow: Date}} OperatorDatabaseTarget */
/** @typedef {{target: OperatorDatabaseTarget; maintenanceClock: {now: Date; source: 'process' | 'database'}; previewed: boolean}} OperatorMutationSafety */
/** @typedef {{database: string; host: string | null; port: number | null; database_now: Date}} OperatorDatabaseRow */
/** @typedef {import('./load-cli-runner.d.cts').CliRunner} CliRunner */
/** @template {CliRunner} T @typedef {import('./load-cli-runner.d.cts').CliRunnerDescriptor<T>} CliRunnerDescriptor */
/** @param {string} name @param {string} exportName @param {string} unavailableMessage */
function cliRunnerDescriptor(name, exportName, unavailableMessage) {
  return {
    builtPath: fileURLToPath(
      new URL(`../../dist/cli/${name}.js`, import.meta.url),
    ),
    sourcePath: fileURLToPath(
      new URL(`../../src/cli/${name}.ts`, import.meta.url),
    ),
    exportName,
    unavailableMessage,
  };
}

/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/organization/organization-status').runOrganizationStatusCommand>} */
const organizationStatusDescriptor = cliRunnerDescriptor(
  'commands/organization/organization-status',
  'runOrganizationStatusCommand',
  'organization status command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/operation-suspension').runOperationSuspensionCommand>} */
const operationSuspensionDescriptor = cliRunnerDescriptor(
  'commands/operation-suspension',
  'runOperationSuspensionCommand',
  'operation suspension command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/operation-suspension').isModelOperationId>} */
const modelOperationValidatorDescriptor = cliRunnerDescriptor(
  'commands/operation-suspension',
  'isModelOperationId',
  'operation suspension command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/organization/organization-identity-issuer-release').runReleaseOrganizationIdentityIssuerCommand>} */
const organizationIdentityIssuerReleaseDescriptor = cliRunnerDescriptor(
  'commands/organization/organization-identity-issuer-release',
  'runReleaseOrganizationIdentityIssuerCommand',
  'identity issuer release command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/identity-config').runSetIdentityConfigCommand>} */
const setIdentityConfigDescriptor = cliRunnerDescriptor(
  'commands/identity-config',
  'runSetIdentityConfigCommand',
  'identity configuration command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/organization/organization-entitlement').runGrantOrganizationEntitlementCommand>} */
const organizationEntitlementDescriptor = cliRunnerDescriptor(
  'commands/organization/organization-entitlement',
  'runGrantOrganizationEntitlementCommand',
  'organization entitlement command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/organization/organization-terms').runSetOrganizationTermsCommand>} */
const organizationTermsDescriptor = cliRunnerDescriptor(
  'commands/organization/organization-terms',
  'runSetOrganizationTermsCommand',
  'organization terms command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/organization/organization-first-owner').runAttachFirstOwnerCommand>} */
const attachFirstOwnerDescriptor = cliRunnerDescriptor(
  'commands/organization/organization-first-owner',
  'runAttachFirstOwnerCommand',
  'first owner attachment command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/sweeps/usage-prune').runUsagePruneCommand>} */
const usagePruneDescriptor = cliRunnerDescriptor(
  'sweeps/usage-prune',
  'runUsagePruneCommand',
  'usage prune command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/sweeps/avatar-sweep').runAvatarSweepCommand>} */
const avatarSweepDescriptor = cliRunnerDescriptor(
  'sweeps/avatar-sweep',
  'runAvatarSweepCommand',
  'avatar sweep command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/avatar/avatar-recovery').runAvatarRecoveryCommand>} */
const avatarRecoveryDescriptor = cliRunnerDescriptor(
  'commands/avatar/avatar-recovery',
  'runAvatarRecoveryCommand',
  'avatar recovery command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/sweeps/notifications-sweep').runNotificationsSweepCommand>} */
const notificationsSweepDescriptor = cliRunnerDescriptor(
  'sweeps/notifications-sweep',
  'runNotificationsSweepCommand',
  'notifications sweep command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/sweeps/registrations-sweep').runRegistrationsSweepCommand>} */
const registrationsSweepDescriptor = cliRunnerDescriptor(
  'sweeps/registrations-sweep',
  'runRegistrationsSweepCommand',
  'registrations sweep command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/sweeps/speaking-audio-upload-sweep').runSpeakingAudioUploadSweepCommand>} */
const speakingAudioUploadSweepDescriptor = cliRunnerDescriptor(
  'sweeps/speaking-audio-upload-sweep',
  'runSpeakingAudioUploadSweepCommand',
  'Speaking Audio upload sweep command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/sweeps/writing-chart-upload-sweep').runWritingChartUploadSweepCommand>} */
const writingChartUploadSweepDescriptor = cliRunnerDescriptor(
  'sweeps/writing-chart-upload-sweep',
  'runWritingChartUploadSweepCommand',
  'Writing chart upload sweep command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/writing/writing-chart-revoke').runWritingChartRevokeCommand>} */
const writingChartRevokeDescriptor = cliRunnerDescriptor(
  'commands/writing/writing-chart-revoke',
  'runWritingChartRevokeCommand',
  'Writing chart revocation command is unavailable',
);

/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/writing/writing-practice-dev-control').runWritingPracticeDevControlCommand>} */
const writingPracticeDevControlDescriptor = cliRunnerDescriptor(
  'commands/writing/writing-practice-dev-control',
  'runWritingPracticeDevControlCommand',
  'Writing Dev control command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/usage/usage-report').runUsageReportCommand>} */
const usageReportDescriptor = cliRunnerDescriptor(
  'commands/usage/usage-report',
  'runUsageReportCommand',
  'usage report command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/usage/public-api-major-report').runPublicApiMajorReportCommand>} */
const publicApiMajorReportDescriptor = cliRunnerDescriptor(
  'commands/usage/public-api-major-report',
  'runPublicApiMajorReportCommand',
  'public API major report command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/sweeps/idempotency-cleanup').runIdempotencyCleanupCommand>} */
const idempotencyCleanupDescriptor = cliRunnerDescriptor(
  'sweeps/idempotency-cleanup',
  'runIdempotencyCleanupCommand',
  'idempotency cleanup command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/usage/quota-reconcile').runQuotaReconciliationCommand>} */
const quotaReconciliationDescriptor = cliRunnerDescriptor(
  'commands/usage/quota-reconcile',
  'runQuotaReconciliationCommand',
  'quota reconciliation command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/restore/restore-guard').readSuppliedBaseline>} */
const restoreGuardDescriptor = cliRunnerDescriptor(
  'commands/restore/restore-guard',
  'readSuppliedBaseline',
  'restore baseline guard is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/restore/restore-evidence').runRestoreEvidenceCommand>} */
const restoreEvidenceDescriptor = cliRunnerDescriptor(
  'commands/restore/restore-evidence',
  'runRestoreEvidenceCommand',
  'restore evidence command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/restore/email-restore-recover').runEmailRestoreRecoverCommand>} */
const emailRestoreRecoverDescriptor = cliRunnerDescriptor(
  'commands/restore/email-restore-recover',
  'runEmailRestoreRecoverCommand',
  'email restore recovery command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/restore/security-journal-reapply').runSecurityJournalReapplyCommand>} */
const securityJournalReapplyDescriptor = cliRunnerDescriptor(
  'commands/restore/security-journal-reapply',
  'runSecurityJournalReapplyCommand',
  'Security journal reapply command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/restore/restore-fence').readSafeSecretFile>} */
const readSafeSecretFileDescriptor = cliRunnerDescriptor(
  'commands/restore/restore-fence',
  'readSafeSecretFile',
  'restore secret file reader is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/redis-ttl-audit').runRedisTtlAuditCommand>} */
const redisTtlAuditDescriptor = cliRunnerDescriptor(
  'commands/redis-ttl-audit',
  'runRedisTtlAuditCommand',
  'Redis TTL audit command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/organization/organization-create').runCreateOrganizationCommand>} */
const createOrganizationDescriptor = cliRunnerDescriptor(
  'commands/organization/organization-create',
  'runCreateOrganizationCommand',
  'organization creation command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/organization/organization-api-key').runCreateOperatorApiKeyCommand>} */
const createOperatorApiKeyDescriptor = cliRunnerDescriptor(
  'commands/organization/organization-api-key',
  'runCreateOperatorApiKeyCommand',
  'operator API key command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/organization/organization-api-key').runRevokeOperatorApiKeyCommand>} */
const revokeOperatorApiKeyDescriptor = cliRunnerDescriptor(
  'commands/organization/organization-api-key',
  'runRevokeOperatorApiKeyCommand',
  'operator API key command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/usage/billing-statement').runBillingStatementCommand>} */
const billingStatementDescriptor = cliRunnerDescriptor(
  'commands/usage/billing-statement',
  'runBillingStatementCommand',
  'billing statement command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/usage/billing-statement').runBillingAdjustCommand>} */
const billingAdjustDescriptor = cliRunnerDescriptor(
  'commands/usage/billing-statement',
  'runBillingAdjustCommand',
  'billing adjustment command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/usage/quota-reconcile').parseTargetMonth>} */
const quotaTargetMonthDescriptor = cliRunnerDescriptor(
  'commands/usage/quota-reconcile',
  'parseTargetMonth',
  'quota reconciliation command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/users/user-account-status').runDisableUserAccountCommand>} */
const disableUserAccountDescriptor = cliRunnerDescriptor(
  'commands/users/user-account-status',
  'runDisableUserAccountCommand',
  'disable user account command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/users/user-account-closure').runCloseUserAccountCommand>} */
const closeUserAccountDescriptor = cliRunnerDescriptor(
  'commands/users/user-account-closure',
  'runCloseUserAccountCommand',
  'close user account command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/users/user-account-erasure-scope').userAccountErasureScope>} */
const erasureScopeDescriptor = cliRunnerDescriptor(
  'commands/users/user-account-erasure-scope',
  'userAccountErasureScope',
  'account erasure scope validation is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/users/user-account-closure').runEraseUserAccountCommand>} */
const eraseUserAccountDescriptor = cliRunnerDescriptor(
  'commands/users/user-account-closure',
  'runEraseUserAccountCommand',
  'erase user account command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/users/user-account-closure').runErasureStatusCommand>} */
const erasureStatusDescriptor = cliRunnerDescriptor(
  'commands/users/user-account-closure',
  'runErasureStatusCommand',
  'account erasure status command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/users/user-account-status').runRestoreUserAccountCommand>} */
const restoreUserAccountDescriptor = cliRunnerDescriptor(
  'commands/users/user-account-status',
  'runRestoreUserAccountCommand',
  'restore user account command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/users/user-account-status').runReopenVerificationCommand>} */
const reopenVerificationDescriptor = cliRunnerDescriptor(
  'commands/users/user-account-status',
  'runReopenVerificationCommand',
  'reopen verification command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/users/user-account-status').runVerificationReportCommand>} */
const verificationReportDescriptor = cliRunnerDescriptor(
  'commands/users/user-account-status',
  'runVerificationReportCommand',
  'verification report command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/users/user-account-status').runRevokeAllRefreshSessionsCommand>} */
const revokeAllRefreshSessionsDescriptor = cliRunnerDescriptor(
  'commands/users/user-account-status',
  'runRevokeAllRefreshSessionsCommand',
  'revoke all refresh sessions command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/users/user-account-status').runInvalidateAllOneTimeTokensCommand>} */
const invalidateAllOneTimeTokensDescriptor = cliRunnerDescriptor(
  'commands/users/user-account-status',
  'runInvalidateAllOneTimeTokensCommand',
  'invalidate all one-time tokens command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/identity-cache-purge').runIdentityCachePurgeCommand>} */
const identityCachePurgeDescriptor = cliRunnerDescriptor(
  'commands/identity-cache-purge',
  'runIdentityCachePurgeCommand',
  'identity cache purge command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/undeliverable-recipient').runUndeliverableRecipientListCommand>} */
const undeliverableRecipientListDescriptor = cliRunnerDescriptor(
  'commands/undeliverable-recipient',
  'runUndeliverableRecipientListCommand',
  'Undeliverable Recipient list command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/undeliverable-recipient').runUndeliverableRecipientRemoveCommand>} */
const undeliverableRecipientRemoveDescriptor = cliRunnerDescriptor(
  'commands/undeliverable-recipient',
  'runUndeliverableRecipientRemoveCommand',
  'Undeliverable Recipient removal command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/mfa-keyring').runMfaResealCommand>} */
const mfaResealDescriptor = cliRunnerDescriptor(
  'commands/mfa-keyring',
  'runMfaResealCommand',
  'MFA keyring reseal command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/mfa-keyring').runMfaKeyStatusCommand>} */
const mfaKeyStatusDescriptor = cliRunnerDescriptor(
  'commands/mfa-keyring',
  'runMfaKeyStatusCommand',
  'MFA keyring status command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/undeliverable-recipient').runUndeliverableRecipientRekeyCommand>} */
const undeliverableRecipientRekeyDescriptor = cliRunnerDescriptor(
  'commands/undeliverable-recipient',
  'runUndeliverableRecipientRekeyCommand',
  'Undeliverable Recipient rekey command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/writing-embed-config').runWritingEmbedOriginListCommand>} */
const writingEmbedOriginListDescriptor = cliRunnerDescriptor(
  'commands/writing-embed-config',
  'runWritingEmbedOriginListCommand',
  'Writing embed origin list command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/writing-embed-config').runWritingEmbedOriginAddCommand>} */
const writingEmbedOriginAddDescriptor = cliRunnerDescriptor(
  'commands/writing-embed-config',
  'runWritingEmbedOriginAddCommand',
  'Writing embed origin add command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/writing-embed-config').runWritingEmbedOriginRemoveCommand>} */
const writingEmbedOriginRemoveDescriptor = cliRunnerDescriptor(
  'commands/writing-embed-config',
  'runWritingEmbedOriginRemoveCommand',
  'Writing embed origin remove command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/clients/operator/operator-end-user-erasure-client').createOperatorEndUserErasureClient>} */
const endUserErasureClientDescriptor = cliRunnerDescriptor(
  'clients/operator/operator-end-user-erasure-client',
  'createOperatorEndUserErasureClient',
  'end-user erasure client is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/sweeps/end-user-erasure-sweep').runEndUserErasureSweepCommand>} */
const endUserErasureSweepDescriptor = cliRunnerDescriptor(
  'sweeps/end-user-erasure-sweep',
  'runEndUserErasureSweepCommand',
  'end-user erasure sweep command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/privacy/end-user-erasure').runStartEndUserErasureCommand>} */
const endUserErasureStartDescriptor = cliRunnerDescriptor(
  'commands/privacy/end-user-erasure',
  'runStartEndUserErasureCommand',
  'end-user erasure command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/privacy/end-user-erasure').runEndUserErasureStatusCommand>} */
const endUserErasureStatusDescriptor = cliRunnerDescriptor(
  'commands/privacy/end-user-erasure',
  'runEndUserErasureStatusCommand',
  'end-user erasure status command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/privacy/end-user-erasure').runResumeEndUserErasureCommand>} */
const endUserErasureResumeDescriptor = cliRunnerDescriptor(
  'commands/privacy/end-user-erasure',
  'runResumeEndUserErasureCommand',
  'end-user erasure resume command is unavailable',
);
/** @type {CliRunnerDescriptor<typeof import('../../src/cli/commands/privacy/end-user-erasure').runAbandonEndUserErasureCommand>} */
const endUserErasureAbandonDescriptor = cliRunnerDescriptor(
  'commands/privacy/end-user-erasure',
  'runAbandonEndUserErasureCommand',
  'end-user erasure abandon command is unavailable',
);

/** @template {CliRunner} T @param {CliRunnerDescriptor<T>} descriptor @param {Parameters<T>} args */
async function runCliCommand(descriptor, ...args) {
  const runner = await loadCliRunner(descriptor);
  return runner(...args);
}

/** @param {Parameters<typeof import('../../src/cli/sweeps/idempotency-cleanup').runIdempotencyCleanupCommand>[0]} input */
async function runIdempotencyCleanup(input) {
  return runCliCommand(idempotencyCleanupDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/avatar/avatar-recovery').runAvatarRecoveryCommand>[0]} input */
async function runAvatarRecovery(input) {
  return runCliCommand(avatarRecoveryDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/users/user-account-status').runDisableUserAccountCommand>[0]} input */
async function runDisableUserAccount(input) {
  return runCliCommand(disableUserAccountDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/users/user-account-status').runRestoreUserAccountCommand>[0]} input */
async function runRestoreUserAccount(input) {
  return runCliCommand(restoreUserAccountDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/users/user-account-status').runReopenVerificationCommand>[0]} input */
async function runReopenVerification(input) {
  return runCliCommand(reopenVerificationDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/users/user-account-status').runVerificationReportCommand>[0]} input */
async function runVerificationReport(input) {
  return runCliCommand(verificationReportDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/users/user-account-status').runRevokeAllRefreshSessionsCommand>[0]} input */
async function runRevokeAllRefreshSessions(input) {
  return runCliCommand(revokeAllRefreshSessionsDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/users/user-account-status').runInvalidateAllOneTimeTokensCommand>[0]} input */
async function runInvalidateAllOneTimeTokens(input) {
  return runCliCommand(invalidateAllOneTimeTokensDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/identity-cache-purge').runIdentityCachePurgeCommand>[0]} input */
async function runIdentityCachePurge(input) {
  return runCliCommand(identityCachePurgeDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/undeliverable-recipient').runUndeliverableRecipientListCommand>[0]} input */
async function runUndeliverableRecipientList(input) {
  return runCliCommand(undeliverableRecipientListDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/undeliverable-recipient').runUndeliverableRecipientRemoveCommand>[0]} input */
async function runUndeliverableRecipientRemove(input) {
  return runCliCommand(undeliverableRecipientRemoveDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/mfa-keyring').runMfaResealCommand>[0]} input */
async function runMfaReseal(input) {
  return runCliCommand(mfaResealDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/mfa-keyring').runMfaKeyStatusCommand>[0]} input */
async function runMfaKeyStatus(input) {
  return runCliCommand(mfaKeyStatusDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/undeliverable-recipient').runUndeliverableRecipientRekeyCommand>[0]} input */
async function runUndeliverableRecipientRekey(input) {
  return runCliCommand(undeliverableRecipientRekeyDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/writing-embed-config').runWritingEmbedOriginListCommand>[0]} input */
async function runWritingEmbedOriginList(input) {
  return runCliCommand(writingEmbedOriginListDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/writing-embed-config').runWritingEmbedOriginAddCommand>[0]} input */
async function runWritingEmbedOriginAdd(input) {
  return runCliCommand(writingEmbedOriginAddDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/writing-embed-config').runWritingEmbedOriginRemoveCommand>[0]} input */
async function runWritingEmbedOriginRemove(input) {
  return runCliCommand(writingEmbedOriginRemoveDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/organization/organization-status').runOrganizationStatusCommand>[0]} input */
async function runOrganizationStatus(input) {
  return runCliCommand(organizationStatusDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/operation-suspension').runOperationSuspensionCommand>[0]} input */
async function runOperationSuspension(input) {
  return runCliCommand(operationSuspensionDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/organization/organization-identity-issuer-release').runReleaseOrganizationIdentityIssuerCommand>[0]} input */
async function runReleaseOrganizationIdentityIssuer(input) {
  return runCliCommand(organizationIdentityIssuerReleaseDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/identity-config').runSetIdentityConfigCommand>[0]} input */
async function runSetIdentityConfig(input) {
  return runCliCommand(setIdentityConfigDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/organization/organization-entitlement').runGrantOrganizationEntitlementCommand>[0]} input */
async function runGrantOrganizationEntitlement(input) {
  return runCliCommand(organizationEntitlementDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/organization/organization-terms').runSetOrganizationTermsCommand>[0]} input */
async function runSetOrganizationTerms(input) {
  return runCliCommand(organizationTermsDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/organization/organization-first-owner').runAttachFirstOwnerCommand>[0]} input */
async function runAttachFirstOwner(input) {
  return runCliCommand(attachFirstOwnerDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/organization/organization-create').runCreateOrganizationCommand>[0]} input */
async function runCreateOrganization(input) {
  return runCliCommand(createOrganizationDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/organization/organization-api-key').runCreateOperatorApiKeyCommand>[0]} input */
async function runCreateOperatorApiKey(input) {
  return runCliCommand(createOperatorApiKeyDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/commands/organization/organization-api-key').runRevokeOperatorApiKeyCommand>[0]} input */
async function runRevokeOperatorApiKey(input) {
  return runCliCommand(revokeOperatorApiKeyDescriptor, input);
}

/** @param {Parameters<typeof import('../../src/cli/sweeps/usage-prune').runUsagePruneCommand>[0]} input */
async function runUsagePrune(input) {
  return runCliCommand(usagePruneDescriptor, input);
}

/**
 * @param {unknown} error
 */
function invalidUsageReportWindow(error) {
  return (
    error instanceof Error &&
    error.message === 'usage report window is invalid' &&
    errorCode(error) === 'USAGE_REPORT_INVALID_WINDOW'
  );
}

/** @param {Parameters<typeof import('../../src/cli/commands/usage/usage-report').runUsageReportCommand>[0]} input */
async function runUsageReport(input) {
  try {
    return await runCliCommand(usageReportDescriptor, input);
  } catch (error) {
    if (invalidUsageReportWindow(error)) {
      usageError();
    }
    throw error;
  }
}

/** @param {unknown} error */
function invalidQuotaMonth(error) {
  return (
    error instanceof Error &&
    error.name === 'InvalidQuotaReconciliationMonthError'
  );
}

/** @param {string | undefined} raw @param {Date} now */
async function parseTargetMonth(raw, now) {
  try {
    return await runCliCommand(quotaTargetMonthDescriptor, raw, now);
  } catch (error) {
    if (invalidQuotaMonth(error)) {
      usageError();
    }
    throw error;
  }
}

/** @param {Parameters<typeof import('../../src/cli/commands/usage/quota-reconcile').runQuotaReconciliationCommand>[0]} input */
async function runQuotaReconciliation(input) {
  try {
    return await runCliCommand(quotaReconciliationDescriptor, input);
  } catch (error) {
    if (invalidQuotaMonth(error)) {
      usageError();
    }
    throw error;
  }
}

/**
 * The `--baseline` a guarded command was given, read through the runner
 * descriptor so a built CLI uses `dist/` and a source run uses tsx.
 * @param {string} path
 * @param {OperatorDatabaseTarget | undefined} target
 */
async function readSuppliedBaseline(path, target) {
  const current =
    target ??
    (await inspectOperatorDatabase(process.env.DATABASE_URL ?? '', 'runtime'));
  const read = await loadCliRunner(restoreGuardDescriptor);
  return read(path, process.env, { database: current.database });
}

/** @type {Record<DatabaseUrlKey, string | undefined>} */
const inheritedDatabaseUrls = {
  DATABASE_URL: process.env.DATABASE_URL,
  CONTROL_PLANE_DATABASE_URL: process.env.CONTROL_PLANE_DATABASE_URL,
};
/** @type {Set<DatabaseUrlKey>} */
const workingEnvDatabaseKeys = new Set();
if (existsSync('.env')) {
  const envSource = await readFile('.env', 'utf8');
  for (const key of /** @type {DatabaseUrlKey[]} */ ([
    'DATABASE_URL',
    'CONTROL_PLANE_DATABASE_URL',
  ])) {
    if (new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`, 'm').test(envSource)) {
      workingEnvDatabaseKeys.add(key);
    }
  }
  loadEnvFile('.env');
}

const runtimeConnectionModule = new URL(
  '../../dist/modules/secrets/infrastructure/runtime-connection.environment.js',
  import.meta.url,
);
let runtimeConnectionLoaded = false;
if (existsSync(runtimeConnectionModule)) {
  const runtimeConnection =
    /** @type {typeof import('../../src/modules/secrets/infrastructure/runtime-connection.environment.ts') & {default?: Record<string, unknown>}} */ (
      await import(runtimeConnectionModule.href)
    );
  const loadRuntimeConnectionEnvironment =
    runtimeConnection.loadRuntimeConnectionEnvironment ??
    runtimeConnection.default?.loadRuntimeConnectionEnvironment;
  if (typeof loadRuntimeConnectionEnvironment !== 'function') {
    throw new Error('runtime connection loader is unavailable');
  }
  loadRuntimeConnectionEnvironment({ env: process.env, target: 'operator' });
  runtimeConnectionLoaded = Boolean(
    process.env.AIHUB_RUNTIME_CONNECTION_SECRETS_FILE?.trim(),
  );
}

/** @param {DatabaseUrlKey} key @returns {string} */
function databaseConfigurationSource(key) {
  if (key === 'DATABASE_URL' && runtimeConnectionLoaded) {
    return 'Vault runtime snapshot (takes precedence over process environment and .env)';
  }
  if (inheritedDatabaseUrls[key] !== undefined) {
    return 'process environment';
  }
  if (workingEnvDatabaseKeys.has(key)) {
    return 'working-directory .env';
  }
  return 'unset';
}

/** @param {string} command @returns {string} */
function selectedDatabaseConfigurationSource(command) {
  if (CONTROL_PLANE_COMMANDS.has(command)) {
    const controlPlaneUrl =
      process.env.CONTROL_PLANE_DATABASE_URL?.trim() ?? '';
    return controlPlaneUrl !== ''
      ? databaseConfigurationSource('CONTROL_PLANE_DATABASE_URL')
      : `DATABASE_URL fallback (${databaseConfigurationSource('DATABASE_URL')})`;
  }
  return databaseConfigurationSource('DATABASE_URL');
}

/**
 * The runtime tier name, defaulting to production like the CLI always did.
 * @returns {import('../../src/common/request-context/aihub-environment').AihubEnvironment}
 */
function runtimeDatabaseScope() {
  const scope = process.env.AIHUB_RUNTIME_DATABASE_SCOPE?.trim() ?? '';
  return scope === ''
    ? 'production'
    : environmentValue(scope, 'AIHUB_RUNTIME_DATABASE_SCOPE');
}

/** @param {string[]} values @returns {CliOptions} */
function parseOptions(values) {
  /** @type {CliOptions} */
  const options = new Map();
  for (let index = 0; index < values.length; index += 1) {
    const name = values[index];
    if (typeof name !== 'string' || !name.startsWith('--')) {
      usageError();
    }
    const value = values[index + 1];
    if (typeof value !== 'string' || value.startsWith('--')) {
      if (name === '--envs') {
        throw new CliUsageError(environmentRequiredMessage('envs'));
      }
      usageError();
    }
    options.set(name.slice(2), value);
    index += 1;
  }
  return options;
}

/** @param {CliOptions} options @param {string} name */
function requiredOption(options, name) {
  const value = options.get(name);
  if (value === undefined || value.trim().length === 0) {
    usageError();
  }
  return value.trim();
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {CliOptions} options */
function validateIdentityIssuer(options) {
  const issuer = requiredOption(options, 'issuer');
  if (issuer.length > 2048) {
    usageError();
  }
  return issuer;
}

/** @param {CliOptions} options @returns {Array<'RS256' | 'ES256'> | undefined} */
function validateIdentityAlgorithms(options) {
  const raw = options.get('allowed-algorithms');
  if (raw === undefined) {
    return undefined;
  }

  const values = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (
    values.length === 0 ||
    new Set(values).size !== values.length ||
    values.some((value) => !IDENTITY_CONFIG_ALGORITHMS.has(value))
  ) {
    usageError();
  }
  return /** @type {Array<'RS256' | 'ES256'>} */ (values);
}

/** @param {CliOptions} options */
function validateIdentityTtl(options) {
  const raw = options.get('max-assertion-ttl-seconds');
  if (raw === undefined) {
    return undefined;
  }

  const value = Number(raw);
  if (
    !Number.isInteger(value) ||
    value <= 0 ||
    value > MAX_ASSERTION_TTL_SECONDS
  ) {
    usageError();
  }
  return value;
}

/** @param {CliOptions} options */
function validateJwksUrl(options) {
  if (!options.has('jwks-url')) {
    return null;
  }

  const value = requiredOption(options, 'jwks-url');
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.username.length > 0 ||
      url.password.length > 0
    ) {
      usageError();
    }
  } catch {
    usageError();
  }
  return value;
}

/** @param {unknown} value */
function validatePublicJwks(value) {
  if (
    !isRecord(value) ||
    !Array.isArray(value.keys) ||
    value.keys.length === 0
  ) {
    usageError();
  }

  for (const candidate of /** @type {unknown[]} */ (value.keys)) {
    if (!isRecord(candidate)) {
      usageError();
    }
    const key = /** @type {Record<string, unknown>} */ (candidate);
    if (
      Object.keys(key).some((member) => PRIVATE_JWK_MEMBERS.has(member)) ||
      (key.alg !== undefined &&
        !IDENTITY_CONFIG_ALGORITHMS.has(/** @type {string} */ (key.alg)))
    ) {
      usageError();
    }

    if (
      (key.alg === 'RS256' && key.kty !== 'RSA') ||
      (key.alg === 'ES256' && key.kty !== 'EC')
    ) {
      usageError();
    }

    if (key.kty === 'RSA') {
      if (
        typeof key.n !== 'string' ||
        key.n.length === 0 ||
        typeof key.e !== 'string' ||
        key.e.length === 0
      ) {
        usageError();
      }
      continue;
    }

    if (
      key.kty !== 'EC' ||
      key.crv !== 'P-256' ||
      typeof key.x !== 'string' ||
      key.x.length === 0 ||
      typeof key.y !== 'string' ||
      key.y.length === 0
    ) {
      usageError();
    }
  }

  return value;
}

/** @param {CliOptions} options */
async function readPublicKeysFile(options) {
  if (!options.has('public-keys-file')) {
    return null;
  }

  const file = requiredOption(options, 'public-keys-file');
  let source;
  try {
    source = await readFile(file, 'utf8');
  } catch {
    usageError();
  }

  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(source);
  } catch {
    usageError();
  }
  return validatePublicJwks(value);
}

/** @param {CliOptions} options */
async function parseIdentityOptions(options) {
  const organizationId = requiredOption(options, 'org');
  const expectRevision = options.get('expect-revision');
  if (expectRevision !== undefined && !/^[1-9]\d*$/.test(expectRevision)) {
    usageError();
  }
  const status = options.get('status');
  if (status !== undefined && status !== 'active' && status !== 'disabled') {
    usageError();
  }

  const hasIdentityFields = [
    'issuer',
    'jwks-url',
    'public-keys-file',
    'allowed-algorithms',
    'max-assertion-ttl-seconds',
  ].some((name) => options.has(name));

  if (status === 'disabled' && !hasIdentityFields) {
    return { organizationId, disableOnly: true, expectRevision };
  }

  const hasJwksUrl = options.has('jwks-url');
  const hasPublicKeysFile = options.has('public-keys-file');
  if (hasJwksUrl && hasPublicKeysFile) {
    usageError();
  }
  if (!hasJwksUrl && !hasPublicKeysFile) {
    usageError();
  }

  return {
    organizationId,
    disableOnly: false,
    expectRevision,
    issuer: validateIdentityIssuer(options),
    jwksUrl: validateJwksUrl(options),
    publicKeysJwks: await readPublicKeysFile(options),
    allowedAlgorithms: validateIdentityAlgorithms(options),
    maxAssertionTtlSeconds: validateIdentityTtl(options),
    status: /** @type {'active' | 'disabled' | undefined} */ (status),
  };
}

/** @param {string} role */
function operatorApplicationName(role) {
  const configuredScope = runtimeDatabaseScope();
  const scope =
    configuredScope === 'production' || configuredScope === 'sandbox'
      ? configuredScope
      : 'unknown';
  return 'aihub-be:' + scope + ':operator:' + role;
}

/** @param {CliOptions} options */
async function createOrganization(options) {
  const name = requiredOption(options, 'name');
  const entitlements = listOption(options, 'entitlements', 'writing');
  const rateLimitRpm = positiveIntegerOption(options, 'rate-limit-rpm', '600');
  const maxConcurrent = positiveIntegerOption(options, 'max-concurrent', '20');
  // Quota and hard stop live on the organization, not the key: they are one
  // budget shared by every key it issues.
  const monthlyRequestQuota = quotaOption(options, 'monthly-quota');
  const hardStopOnQuota = booleanOption(options, 'hard-stop');
  const safety = await prepareOperatorMutation('org:create', options);
  if (safety?.previewed === true) return;

  const outcome = await runCreateOrganization({
    databaseUrl: controlPlaneDatabaseUrl(),
    name,
    entitlements,
    rateLimitRpm,
    maxConcurrent,
    monthlyRequestQuota,
    hardStopOnQuota,
  });
  if (outcome !== 'created') {
    usageError();
  }
}

// Operator key issuance and revocation record an Organization Audit Event, so
// both need `--actor`: the operator's own AIHUB User Account (ADR-0044). The
// runner mints the raw key and prints it after commit; stdout stays exactly the
// raw key because `demo-bootstrap` captures it.
/** @returns {string} */
function controlPlaneDatabaseUrl() {
  const explicit = process.env.CONTROL_PLANE_DATABASE_URL?.trim();
  if (explicit !== undefined && explicit !== '') return explicit;
  if (process.env.AIHUB_RUNTIME_DATABASE_SCOPE?.trim() === 'sandbox') {
    throw new Error(
      'CONTROL_PLANE_DATABASE_URL is required for control-plane commands from Sandbox',
    );
  }
  return process.env.DATABASE_URL ?? '';
}

/**
 * The database holding the End-User erasure workflow: always the Production
 * control plane. Sandbox reaches it through its restricted shared login, whose
 * row policies allow changes to Sandbox steps only (ADR-0231).
 * @returns {string}
 */
function erasureWorkflowDatabaseUrl() {
  if (runtimeDatabaseScope() !== 'sandbox') return controlPlaneDatabaseUrl();
  return process.env.CONTROL_PLANE_READ_DATABASE_URL?.trim() ?? '';
}

/** @param {string} databaseUrl @param {string} role @returns {Promise<OperatorDatabaseTarget>} */
async function inspectOperatorDatabase(databaseUrl, role) {
  if (databaseUrl.trim().length === 0) {
    throw new Error('operator database URL is required');
  }
  const pg = /** @type {typeof import('pg')} */ (await import('pg'));
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    application_name: operatorApplicationName(role + ':inspect'),
    max: 1,
    connectionTimeoutMillis: 1_000,
    idleTimeoutMillis: 1_000,
    statement_timeout: 5_000,
  });
  try {
    const result =
      /** @type {import('pg').QueryResult<OperatorDatabaseRow>} */ (
        await pool.query(
          'SELECT current_database() AS database, inet_server_addr() AS host, inet_server_port() AS port, clock_timestamp() AS database_now',
        )
      );
    const row = result.rows[0];
    if (
      row === undefined ||
      typeof row.database !== 'string' ||
      (row.host !== null && typeof row.host !== 'string') ||
      (row.port !== null && typeof row.port !== 'number') ||
      !(row.database_now instanceof Date)
    ) {
      throw new Error('operator database target is invalid');
    }
    const configured = new URL(databaseUrl);
    const databaseNow = new Date(row.database_now);
    return {
      database: row.database,
      deployment: classifyDatabase(row.database),
      host:
        row.host !== undefined && row.host !== null && row.host.length > 0
          ? row.host
          : configured.hostname,
      port: row.port ?? Number(configured.port || '5432'),
      databaseNow,
    };
  } catch {
    throw new Error('operator database target could not be inspected');
  } finally {
    await pool.end().catch(() => undefined);
  }
}

/** @param {string | undefined} command @param {CliOptions} options @returns {Promise<OperatorMutationSafety | undefined>} */
async function prepareOperatorMutation(command, options) {
  const mutating = isMutatingCommand(command, options);
  if (!mutating) {
    if (options.has('target') || options.has('dry-run')) usageError();
    return undefined;
  }
  if (command === undefined) usageError();

  const requestedTarget = options.get('target');
  options.delete('target');
  const dryRun = booleanOption(options, 'dry-run');
  const databaseUrl = CONTROL_PLANE_COMMANDS.has(command)
    ? controlPlaneDatabaseUrl()
    : (process.env.DATABASE_URL ?? '');
  const target = await inspectOperatorDatabase(
    databaseUrl,
    CONTROL_PLANE_COMMANDS.has(command) ? 'control-plane' : 'runtime',
  );
  requireTargetConfirmation(
    target.deployment,
    requestedTarget,
    command === 'restore:evidence' || command === 'email:restore-recover',
  );
  if (command === 'user:erase') {
    if (target.deployment !== 'test' && requestedTarget === undefined) {
      throw new Error('user:erase requires an explicit --target');
    }
    const scope = process.env.AIHUB_RUNTIME_DATABASE_SCOPE?.trim() ?? '';
    if (target.deployment !== 'test') {
      requireStorageDeployment(target.deployment, scope);
    }
    const validateErasureScope = await loadCliRunner(erasureScopeDescriptor);
    console.error(
      JSON.stringify({
        event: 'operator_cli_erasure_scope',
        ...validateErasureScope(scope),
      }),
    );
  }
  if (CONTROL_PLANE_COMMANDS.has(command)) {
    requireControlPlaneDatabase(target.deployment);
  }

  const processNow = new Date();
  const maintenanceClock = effectiveMaintenanceTime(
    processNow,
    target.databaseNow,
  );
  const runtimeScope = runtimeDatabaseScope();
  if (
    [
      'avatar:sweep',
      'avatar:recover',
      'speaking:audio-upload-sweep',
      'writing:chart-upload-sweep',
      'writing:chart-revoke',
    ].includes(command)
  ) {
    requireStorageDeployment(target.deployment, runtimeScope);
  }

  console.error(formatOperatorTarget(target));
  console.error(
    `database source: selected=${selectedDatabaseConfigurationSource(command)}; DATABASE_URL=${databaseConfigurationSource('DATABASE_URL')}; CONTROL_PLANE_DATABASE_URL=${databaseConfigurationSource('CONTROL_PLANE_DATABASE_URL')}`,
  );
  if (options.has('actor')) {
    console.error('actor identity source: self-declared via --actor');
  }

  if (dryRun && !NATIVE_DRY_RUN_COMMANDS.has(command)) {
    options.delete('dry-run');
    console.error(
      JSON.stringify({
        event: 'operator_cli_preview',
        ...previewOperatorMutation(command, options),
      }),
    );
    return { target, maintenanceClock, previewed: true };
  }

  if (!NATIVE_DRY_RUN_COMMANDS.has(command)) options.delete('dry-run');
  return { target, maintenanceClock, previewed: false };
}

/** @param {OperatorDeployment} deployment @returns {'production' | 'sandbox'} */
function requireAvatarDeployment(deployment) {
  if (deployment !== 'production' && deployment !== 'sandbox') usageError();
  return deployment;
}

/**
 * The narrow preflight for a dump capture (#2440): it reads a restored scratch
 * copy by design, so the scratch database is expected to be unclassified, but
 * it is still a mutating command that writes a baseline file. The command
 * itself re-checks that the connection is the named scratch database, that the
 * fence holds, and the dump acknowledgement rules; nothing else is relaxed.
 * @param {CliOptions} options
 * @param {CliOptions} options
 * @param {string} databaseUrl the scratch connection, already read once
 * @returns {Promise<OperatorMutationSafety | undefined>}
 */
async function prepareScratchCapture(options, databaseUrl) {
  if (options.has('target') || options.has('dry-run')) usageError();
  const scratch = requiredOption(options, 'scratch-database');
  // A name that merely contains "scratch" is not proof: the operator must
  // declare this exact database as the dump target in a mounted marker.
  const declared = (await readRestoreScratchMarker()).trim();
  if (declared !== scratch) {
    throw new Error(
      'the scratch marker does not name --scratch-database; declare the restored dump database first',
    );
  }
  const target = await inspectOperatorDatabase(databaseUrl, 'runtime');
  if (target.database !== scratch) {
    throw new Error(
      'DATABASE_URL does not point at --scratch-database; restore the dump there and point the container at it',
    );
  }
  if (!/restore|scratch/i.test(target.database)) {
    throw new Error(
      '--scratch-database must be a restore or scratch database, not a live one',
    );
  }
  console.error(formatOperatorTarget(target));
  console.error(
    'database source: selected=restore:evidence scratch connection file',
  );
  if (options.has('actor')) {
    console.error('actor identity source: self-declared via --actor');
  }
  return {
    target,
    maintenanceClock: effectiveMaintenanceTime(new Date(), target.databaseNow),
    previewed: false,
  };
}

/**
 * The scratch connection for a dump capture: the file named by
 * --scratch-database-url-file, or the container's DATABASE_URL when the
 * operator points the whole one-off at the scratch database.
 * @param {CliOptions} options
 * @returns {Promise<string>}
 */
async function scratchDatabaseUrl(options) {
  const file = options.get('scratch-database-url-file');
  if (file === undefined) return process.env.DATABASE_URL ?? '';
  const value = (
    await readSafeScratchUrlFile(
      requiredOption(options, 'scratch-database-url-file'),
    )
  ).trim();
  if (value === '') throw new Error('the scratch database URL file is empty');
  return value;
}

/**
 * The scratch URL file is secret-bearing: it must be a regular file reached
 * without symlinks and not group/world-readable. The value is never printed.
 * @param {string} path
 * @returns {Promise<string>}
 */
async function readSafeScratchUrlFile(path) {
  const content = await runCliCommand(readSafeSecretFileDescriptor, path);
  return typeof content === 'string' ? content : String(content);
}

/**
 * The operator-declared dump target, mounted read-only.
 * @returns {Promise<string>}
 */
async function readRestoreScratchMarker() {
  const path =
    process.env.AIHUB_RESTORE_SCRATCH_MARKER?.trim() ??
    '/run/aihub-scratch/target';
  return readSafeScratchUrlFile(path);
}

/** @param {OperatorMutationSafety | undefined} safety @returns {OperatorMutationSafety} */
function requireOperatorSafety(safety) {
  if (safety === undefined) {
    throw new Error('operator mutation preflight is missing');
  }
  return safety;
}

/** @param {CliOptions} options */
async function createKey(options) {
  const organizationId = requiredOption(options, 'org');
  const actorUsername = requiredOption(options, 'actor');
  const name = requiredOption(options, 'name');
  const scopes = listOption(options, 'scopes', 'writing.grade');
  // A new key is bound to one environment and issued under its display prefix.
  const environment = environmentOption(options, 'envs');
  const internal = booleanOption(options, 'internal');
  const safety = await prepareOperatorMutation('key:create', options);
  if (safety?.previewed === true) return;

  const outcome = await runCreateOperatorApiKey({
    databaseUrl: controlPlaneDatabaseUrl(),
    organizationId,
    actorUsername,
    environment,
    name,
    scopes,
    internal,
  });
  if (outcome !== 'created') {
    usageError();
  }
}

/** @param {CliOptions} options */
async function revokeKey(options) {
  const apiKeyId = requiredOption(options, 'key');
  const actorUsername = requiredOption(options, 'actor');
  const safety = await prepareOperatorMutation('key:revoke', options);
  if (safety?.previewed === true) return;

  const outcome = await runRevokeOperatorApiKey({
    databaseUrl: controlPlaneDatabaseUrl(),
    redisUrl: process.env.REDIS_URL,
    apiKeyId,
    actorUsername,
  });
  if (outcome !== 'revoked' && outcome !== 'unchanged') {
    usageError();
  }
}

/** @param {CliOptions} options */
async function setIdentity(options) {
  const input = await parseIdentityOptions(options);
  const actorUsername = requiredOption(options, 'actor');
  const safety = await prepareOperatorMutation('identity:set', options);
  if (safety?.previewed === true) return;

  const outcome = await runSetIdentityConfig({
    databaseUrl: controlPlaneDatabaseUrl(),
    redisUrl: process.env.REDIS_URL,
    organizationId: input.organizationId,
    actorUsername,
    disableOnly: input.disableOnly,
    expectRevision: input.expectRevision,
    issuer: input.issuer,
    jwksUrl: input.jwksUrl,
    publicKeysJwks: input.publicKeysJwks,
    allowedAlgorithms: input.allowedAlgorithms,
    maxAssertionTtlSeconds: input.maxAssertionTtlSeconds,
    status: input.status,
  });
  if (
    outcome !== 'saved' &&
    outcome !== 'unchanged' &&
    outcome !== 'disabled' &&
    outcome !== 'already_disabled'
  ) {
    usageError();
  }
}

/** @param {CliOptions} options */
async function cleanupIdempotency(options) {
  const safety = requireOperatorSafety(
    await prepareOperatorMutation('idempotency:cleanup', options),
  );
  if (safety?.previewed) return;

  await runIdempotencyCleanup({
    databaseUrl: process.env.DATABASE_URL ?? '',
    now: safety.maintenanceClock.now,
    cutoffSource: safety.maintenanceClock.source,
  });
}

/** @param {CliOptions} options */
async function reconcileQuotaCommand(options) {
  const requestedMonth = options.get('month');
  const now = new Date();
  await parseTargetMonth(requestedMonth, now);
  const databaseUrl = process.env.DATABASE_URL ?? '';
  const redisUrl = process.env.REDIS_URL ?? '';
  if (databaseUrl.trim().length > 0 && redisUrl.trim().length > 0) {
    const safety = await prepareOperatorMutation('quota:reconcile', options);
    if (safety?.previewed === true) return;
  }
  await runQuotaReconciliation({
    requestedMonth,
    now,
    databaseUrl,
    redisUrl,
    dryRun: booleanOption(options, 'dry-run'),
    neverLower: booleanOption(options, 'never-lower'),
  });
}

/** @param {CliOptions} options */
async function auditRedisTtlCommand(options) {
  if (options.size > 0) {
    usageError();
  }

  const summary = /** @type {{ missingTtl: number }} */ (
    await runCliCommand(redisTtlAuditDescriptor, {
      redisUrl: process.env.REDIS_URL ?? '',
    })
  );
  if (summary.missingTtl > 0) {
    throw new Error('AIHUB Redis keys without TTL were detected');
  }
}

// Suspension and restoration are operator acts with no Bearer route
// (ADR-0044). `--actor` names the operator's own AIHUB User Account, which the
// audit event records; an unknown Organization or actor is a usage error, so
// scripts can tell a bad command from an operational failure.
/** @param {CliOptions} options @param {'active' | 'suspended'} status */
async function organizationStatusCommand(options, status) {
  const organizationId = requiredOption(options, 'org');
  const actorUsername = requiredOption(options, 'actor');
  const safety = await prepareOperatorMutation(
    status === 'suspended' ? 'org:suspend' : 'org:restore',
    options,
  );
  if (safety?.previewed === true) return;

  const outcome = await runOrganizationStatus({
    databaseUrl: controlPlaneDatabaseUrl(),
    redisUrl: process.env.REDIS_URL,
    organizationId,
    actorUsername,
    status,
  });
  if (outcome === 'organization_not_found' || outcome === 'actor_invalid') {
    usageError();
  }
}

/** @param {CliOptions} options @param {boolean} suspend */
async function operationSuspensionCommand(options, suspend) {
  const operation = requiredOption(options, 'operation');
  if (
    (await runCliCommand(modelOperationValidatorDescriptor, operation)) !== true
  ) {
    usageError();
  }
  const environment = requiredOption(options, 'environment');
  if (
    environment !== 'production' &&
    environment !== 'sandbox' &&
    environment !== 'both'
  )
    usageError();
  const actorUsername = requiredOption(options, 'actor');
  const reason = requiredOption(options, 'reason');
  if (reason.length > 500) usageError();

  const command = suspend ? 'operation:suspend' : 'operation:resume';
  const safety = await prepareOperatorMutation(command, options);
  if (safety?.previewed === true) return;

  /** @type {Partial<Record<'production' | 'sandbox', string>>} */
  const runtimeDatabaseUrls = {};
  if (suspend) {
    /** @type {Array<'production' | 'sandbox'>} */
    const environments =
      environment === 'both' ? ['production', 'sandbox'] : [environment];
    for (const targetEnvironment of environments) {
      const setting = `AIHUB_OPERATION_SUSPENSION_${targetEnvironment.toUpperCase()}_DATABASE_URL`;
      const configuredUrl = process.env[setting]?.trim() ?? '';
      const databaseUrl =
        configuredUrl !== ''
          ? configuredUrl
          : runtimeDatabaseScope() === targetEnvironment
            ? (process.env.DATABASE_URL ?? '')
            : '';
      // Each tier's CLI holds only its own runtime database (ADR-0244). The
      // suspension still applies to the other tier; its drain stays unconfirmed.
      if (databaseUrl.trim().length === 0) {
        console.error(
          JSON.stringify({
            event: 'operator_cli_suspension_runtime_target_unavailable',
            environment: targetEnvironment,
          }),
        );
        continue;
      }
      const target = await inspectOperatorDatabase(databaseUrl, 'runtime');
      if (target.deployment !== targetEnvironment) {
        throw new Error(
          `runtime evidence database target is ${target.deployment}, not ${targetEnvironment}`,
        );
      }
      console.error(
        JSON.stringify({
          event: 'operator_cli_suspension_runtime_target',
          environment: targetEnvironment,
          host: target.host,
          port: target.port,
          database: target.database,
        }),
      );
      runtimeDatabaseUrls[targetEnvironment] = databaseUrl;
    }
  }

  const outcome = await runOperationSuspension({
    controlPlaneDatabaseUrl: controlPlaneDatabaseUrl(),
    runtimeDatabaseUrls,
    operation,
    environment: /** @type {'production' | 'sandbox' | 'both'} */ (environment),
    suspended: suspend,
    actorUsername,
    reason,
  });
  if (outcome === 'actor_invalid') usageError();
  if (outcome === 'invalid_operation' || outcome === 'invalid_reason') {
    usageError();
  }
  if (outcome === 'unconfirmed' || outcome === 'superseded') {
    process.exitCode = 3;
  }
}

/** @param {CliOptions} options */
async function organizationGrantEntitlementCommand(options) {
  const organizationId = requiredOption(options, 'org');
  const actorUsername = requiredOption(options, 'actor');
  const entitlement = requiredOption(options, 'entitlement');
  const safety = await prepareOperatorMutation(
    'org:grant-entitlement',
    options,
  );
  if (safety?.previewed === true) return;

  const outcome = /** @type {string} */ (
    await runGrantOrganizationEntitlement({
      databaseUrl: controlPlaneDatabaseUrl(),
      redisUrl: process.env.REDIS_URL,
      organizationId,
      actorUsername,
      entitlement,
    })
  );
  if (!['granted', 'unchanged'].includes(outcome)) usageError();
}

// Commercial terms (#146): only the named ones change. They are parsed before
// the target check, so an invalid value never opens a database.
/** @param {CliOptions} options */
async function organizationSetTermsCommand(options) {
  const organizationId = requiredOption(options, 'org');
  const actorUsername = requiredOption(options, 'actor');
  const terms = organizationTermsOptions(options);
  const safety = await prepareOperatorMutation('org:set-terms', options);
  if (safety?.previewed === true) return;

  const outcome = await runSetOrganizationTerms({
    databaseUrl: controlPlaneDatabaseUrl(),
    redisUrl: process.env.REDIS_URL,
    organizationId,
    actorUsername,
    terms,
  });
  if (outcome !== 'changed' && outcome !== 'unchanged') usageError();
}

// First Owner Attachment (ADR-0045): the bootstrap for an Organization
// `org:create` provisioned, which starts with no members. Every refusal is a
// usage error, named by the command before it exits.
/** @param {CliOptions} options */
async function attachFirstOwnerCommand(options) {
  const organizationId = requiredOption(options, 'org');
  const ownerUsername = requiredOption(options, 'owner');
  const actorUsername = requiredOption(options, 'actor');
  const safety = await prepareOperatorMutation('org:attach-owner', options);
  if (safety?.previewed === true) return;

  const outcome = await runAttachFirstOwner({
    databaseUrl: controlPlaneDatabaseUrl(),
    organizationId,
    ownerUsername,
    actorUsername,
  });
  if (outcome !== 'attached' && outcome !== 'unchanged') {
    usageError();
  }
}

// Disabling and restoring user accounts are operator acts (ADR-0158).
// `--actor` names the operator's own active AIHUB User Account for audit;
// an unknown user or actor is a usage error.
/** @param {CliOptions} options @param {'active' | 'disabled'} status */
async function userAccountStatusCommand(options, status) {
  const user = requiredOption(options, 'user');
  const actorUsername = requiredOption(options, 'actor');
  const command = status === 'disabled' ? 'user:disable' : 'user:restore';
  const safety = await prepareOperatorMutation(command, options);
  if (safety?.previewed === true) return;

  const outcome =
    status === 'disabled'
      ? await runDisableUserAccount({
          databaseUrl: controlPlaneDatabaseUrl(),
          user,
          actorUsername,
        })
      : await runRestoreUserAccount({
          databaseUrl: controlPlaneDatabaseUrl(),
          user,
          actorUsername,
        });
  if (outcome === 'user_not_found' || outcome === 'actor_invalid') {
    usageError();
  }
  if (
    outcome === 'account_closed' ||
    outcome === 'not_disabled' ||
    outcome === 'unverified'
  ) {
    throw new Error(`${command} refused; nothing was changed`);
  }
}

// ADR-0272 recovery: a disabled account with no Email Verification Proof is
// reopened to pending verification and mailed a fresh verification link.
/** @param {CliOptions} options */
async function userResendVerificationCommand(options) {
  const user = requiredOption(options, 'user');
  const actorUsername = requiredOption(options, 'actor');
  const safety = await prepareOperatorMutation(
    'user:resend-verification',
    options,
  );
  if (safety?.previewed === true) return;

  const outcome = await runReopenVerification({
    databaseUrl: controlPlaneDatabaseUrl(),
    user,
    actorUsername,
  });
  if (outcome === 'user_not_found' || outcome === 'actor_invalid') {
    usageError();
  }
  if (outcome !== 'reopened') {
    throw new Error('user:resend-verification refused; nothing was changed');
  }
}

// Read-only: the active accounts an old restore left without Email Verification
// Proof (ADR-0272). Nothing is changed here.
/** @param {CliOptions} options */
async function userVerificationReportCommand(options) {
  if (options.has('dry-run') || options.has('target')) usageError();
  const actorUsername = requiredOption(options, 'actor');
  await runVerificationReport({
    databaseUrl: controlPlaneDatabaseUrl(),
    actorUsername,
  });
}

const CLOSURE_REASONS = new Set(['subject_request', 'operator_decision']);

// Account closure is terminal (ADR-0209, ADR-0210). `--reason` says why:
// `subject_request` when the person asked, `operator_decision` otherwise.
// `--dry-run true` runs the closure and rolls it back, so the preview names
// the sessions, memberships, and blocking Organizations a real run meets.
/** @param {CliOptions} options */
async function userAccountClosureCommand(options) {
  const user = requiredOption(options, 'user');
  const actorUsername = requiredOption(options, 'actor');
  const reason = requiredOption(options, 'reason');
  if (!CLOSURE_REASONS.has(reason)) usageError();
  const dryRun = booleanOption(options, 'dry-run');
  const safety = requireOperatorSafety(
    await prepareOperatorMutation('user:close', options),
  );

  const outcome = await runCliCommand(closeUserAccountDescriptor, {
    databaseUrl: controlPlaneDatabaseUrl(),
    runtimeScope:
      safety.target.deployment === 'test'
        ? runtimeDatabaseScope()
        : safety.target.deployment,
    user,
    actorUsername,
    reason: /** @type {'subject_request' | 'operator_decision'} */ (reason),
    dryRun,
  });
  if (outcome === 'user_not_found' || outcome === 'actor_invalid') {
    usageError();
  }
  if (outcome === 'sole_owner' || outcome === 'actor_is_target') {
    throw new Error('user:close refused; nothing was changed');
  }
  if (outcome === 'erasure_incomplete') {
    throw new Error(
      'Account remains closed; resume erasure with user:erase and the account ID above',
    );
  }
}

/** @param {CliOptions} options */
async function userAccountErasureCommand(options) {
  const userAccountId = requiredOption(options, 'user');
  if (!/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(userAccountId)) usageError();
  if (!booleanOption(options, 'reviewed')) {
    throw new Error('user:erase requires --reviewed true');
  }
  const safety = requireOperatorSafety(
    await prepareOperatorMutation('user:erase', options),
  );
  if (safety.previewed) return;
  const outcome = await runCliCommand(eraseUserAccountDescriptor, {
    databaseUrl: process.env.DATABASE_URL ?? '',
    runtimeScope: process.env.AIHUB_RUNTIME_DATABASE_SCOPE?.trim() ?? '',
    userAccountId,
  });
  if (outcome !== 'erased') throw new Error('user:erase did not complete');
}

/** @param {CliOptions} options */
async function userAccountErasureStatusCommand(options) {
  if (options.has('dry-run')) usageError();
  const userAccountId = requiredOption(options, 'user');
  if (!/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(userAccountId)) usageError();
  const requestedTarget = requiredOption(options, 'target');
  const databaseUrl = process.env.DATABASE_URL ?? '';
  const target = await inspectOperatorDatabase(databaseUrl, 'runtime');
  requireTargetConfirmation(target.deployment, requestedTarget);
  console.error(formatOperatorTarget(target));
  await runCliCommand(erasureStatusDescriptor, {
    databaseUrl,
    userAccountId,
  });
}

/** @param {CliOptions} options */
async function undeliverableRecipientListCommand(options) {
  const requestedTarget = requiredOption(options, 'target');
  const status = options.get('status') ?? 'active';
  if (status !== 'active' && status !== 'removed' && status !== 'all') {
    usageError();
  }
  const limit = positiveIntegerOption(options, 'limit', '100');
  if (limit > 1000) usageError();
  const databaseUrl = process.env.DATABASE_URL ?? '';
  const target = await inspectOperatorDatabase(databaseUrl, 'runtime');
  requireTargetConfirmation(target.deployment, requestedTarget);
  console.error(formatOperatorTarget(target));
  await runUndeliverableRecipientList({
    databaseUrl,
    status,
    limit,
    ...(options.get('cursor') === undefined
      ? {}
      : { cursor: options.get('cursor') }),
  });
}

/** @param {CliOptions} options */
async function undeliverableRecipientRemoveCommand(options) {
  const id = requiredOption(options, 'id');
  requiredOption(options, 'target');
  const reason = options.get('reason');
  if (reason === undefined || reason.trim().length === 0) usageError();
  if (
    reason.length > 500 ||
    Array.from(reason).some((character) => {
      const code = character.codePointAt(0);
      return code !== undefined && (code <= 0x1f || code === 0x7f);
    })
  ) {
    usageError();
  }
  const safety = requireOperatorSafety(
    await prepareOperatorMutation('email:undeliverable:remove', options),
  );
  await runUndeliverableRecipientRemove({
    databaseUrl: process.env.DATABASE_URL ?? '',
    id,
    reason,
    dryRun: options.get('dry-run')?.trim().toLowerCase() === 'true',
  });
  void safety;
}

/** @param {CliOptions} options */
async function resealMfaKeyringCommand(options) {
  const targetKeyId = requiredOption(options, 'target');
  const batchSize = positiveIntegerOption(options, 'batch-size', '100');
  if (batchSize > 1000) usageError();
  const dryRun = booleanOption(options, 'dry-run');
  const deployment = requiredOption(options, 'deployment');
  if (deployment !== 'production' && deployment !== 'sandbox') usageError();
  const safetyOptions = new Map(options);
  safetyOptions.set('target', deployment);
  await prepareOperatorMutation('mfa:reseal', safetyOptions);
  await runMfaReseal({
    databaseUrl: process.env.DATABASE_URL ?? '',
    targetKeyId,
    batchSize,
    dryRun,
  });
}

/** @param {CliOptions} options */
async function mfaKeyStatusCommand(options) {
  const requestedTarget = requiredOption(options, 'deployment');
  if (requestedTarget !== 'production' && requestedTarget !== 'sandbox')
    usageError();
  const databaseUrl = process.env.DATABASE_URL ?? '';
  const target = await inspectOperatorDatabase(databaseUrl, 'runtime');
  requireTargetConfirmation(target.deployment, requestedTarget);
  console.error(formatOperatorTarget(target));
  await runMfaKeyStatus({ databaseUrl });
}

/** @param {CliOptions} options */
async function undeliverableRecipientRekeyCommand(options) {
  const toKey = requiredOption(options, 'to-key');
  requiredOption(options, 'target');
  const safety = requireOperatorSafety(
    await prepareOperatorMutation('email:undeliverable:rekey', options),
  );
  await runUndeliverableRecipientRekey({
    databaseUrl: process.env.DATABASE_URL ?? '',
    toKey,
    dryRun: options.get('dry-run')?.trim().toLowerCase() === 'true',
  });
  void safety;
}

/** @param {CliOptions} options */
async function writingEmbedOriginListCommand(options) {
  const requestedTarget = requiredOption(options, 'target');
  const organizationId = requiredOption(options, 'org');
  const environment = requiredOption(options, 'environment');
  if (environment !== 'production' && environment !== 'sandbox') {
    usageError();
  }
  const databaseUrl = controlPlaneDatabaseUrl();
  const target = await inspectOperatorDatabase(databaseUrl, 'control-plane');
  requireTargetConfirmation(target.deployment, requestedTarget);
  console.error(formatOperatorTarget(target));
  await runWritingEmbedOriginList({
    databaseUrl,
    organizationId,
    environment,
  });
}

/** @param {CliOptions} options */
async function writingEmbedOriginAddCommand(options) {
  const organizationId = requiredOption(options, 'org');
  const environment = requiredOption(options, 'environment');
  const origin = requiredOption(options, 'origin');
  const actorUsername = requiredOption(options, 'actor');
  requiredOption(options, 'target');
  if (environment !== 'production' && environment !== 'sandbox') {
    usageError();
  }
  const safety = await prepareOperatorMutation(
    'writing:embed-origin-add',
    options,
  );
  if (safety?.previewed === true) return;
  await runWritingEmbedOriginAdd({
    databaseUrl: controlPlaneDatabaseUrl(),
    organizationId,
    environment,
    origin,
    actorUsername,
  });
}

/** @param {CliOptions} options */
async function writingEmbedOriginRemoveCommand(options) {
  const organizationId = requiredOption(options, 'org');
  const environment = requiredOption(options, 'environment');
  const origin = requiredOption(options, 'origin');
  const actorUsername = requiredOption(options, 'actor');
  requiredOption(options, 'target');
  if (environment !== 'production' && environment !== 'sandbox') {
    usageError();
  }
  const safety = await prepareOperatorMutation(
    'writing:embed-origin-remove',
    options,
  );
  if (safety?.previewed === true) return;
  await runWritingEmbedOriginRemove({
    databaseUrl: controlPlaneDatabaseUrl(),
    organizationId,
    environment,
    origin,
    actorUsername,
  });
}

// Revokes all active refresh and web sessions across all accounts
// (ADR-0158, ADR-0263 decision 5).
/** @param {CliOptions} options */
async function revokeAllRefreshSessionsCommand(options) {
  const actorUsername = requiredOption(options, 'actor');
  const safety = await prepareOperatorMutation(
    'session:revoke-all-refresh',
    options,
  );
  if (safety?.previewed === true) return;

  const outcome = await runRevokeAllRefreshSessions({
    databaseUrl: controlPlaneDatabaseUrl(),
    actorUsername,
  });
  if (outcome === 'actor_invalid') {
    usageError();
  }
}

// Blanket post-restore reset of outstanding one-time tokens (ADR-0263
// decision 5): rows consumed in the lost window are open again here.
/** @param {CliOptions} options */
async function invalidateAllOneTimeTokensCommand(options) {
  const actorUsername = requiredOption(options, 'actor');
  const safety = await prepareOperatorMutation('token:invalidate-all', options);
  if (safety?.previewed === true) return;

  const outcome = await runInvalidateAllOneTimeTokens({
    databaseUrl: controlPlaneDatabaseUrl(),
    actorUsername,
  });
  if (outcome === 'actor_invalid') {
    usageError();
  }
}

// Drops Redis identity caches after a restore (ADR-0263 decision 5). Run it
// only once surviving quota counters are captured; quota, rate and BullMQ
// keys are outside the purged prefixes.
/** @param {CliOptions} options */
async function purgeIdentityCacheCommand(options) {
  requiredOption(options, 'actor');
  const safety = await prepareOperatorMutation('identity:cache-purge', options);
  if (safety?.previewed === true) return;

  await runIdentityCachePurge({
    redisUrl: process.env.REDIS_URL ?? '',
  });
}

// Records, checks or conservatively recovers the usage, quota, Sandbox,
// idempotency and billing evidence a restore loses (#2440, ADR-0265,
// ADR-0275). `--capture` runs before the restore, while the stores are still
// readable; `--check` and `--apply` run after it, with the fence still held.
/** @param {CliOptions} options */
async function restoreEvidenceCommand(options) {
  const actor = requiredOption(options, 'actor');
  const capture = booleanOption(options, 'capture');
  const apply = booleanOption(options, 'apply');
  const check = booleanOption(options, 'check');
  // At most one mode; none given is check, the read-only default.
  if ([capture, apply, check].filter(Boolean).length > 1) usageError();
  const mode = capture ? 'capture' : apply ? 'apply' : 'check';
  const source = options.get('source');
  if (source !== undefined && source !== 'live' && source !== 'dump') {
    usageError();
  }
  const dumpSourced = source === 'dump';
  // A dump capture may name its scratch connection in a file; every other
  // mode uses the container's live tier URL.
  const databaseUrl =
    dumpSourced && capture
      ? await scratchDatabaseUrl(options)
      : (process.env.DATABASE_URL ?? '');
  const redisUrl = process.env.REDIS_URL ?? '';
  // A dump capture reads a restored scratch copy, not a live deployment, so
  // it may name a scratch database the deployment map cannot classify. The
  // command itself still requires the named scratch identity, the held fence
  // and the dump acknowledgement rules. A dump check or apply runs against the
  // restored deployment and takes the ordinary preflight.
  const safety =
    dumpSourced && capture
      ? // The URL read above is the one proven and the one dispatched: the
        // secret file is never read a second time.
        await prepareScratchCapture(options, databaseUrl)
      : await prepareOperatorMutation('restore:evidence', options);
  if (safety?.previewed === true) return;
  await runCliCommand(restoreEvidenceDescriptor, {
    databaseUrl,
    redisUrl,
    actor,
    mode,
    ...(options.has('out') ? { out: requiredOption(options, 'out') } : {}),
    ...(options.has('baseline')
      ? { baseline: requiredOption(options, 'baseline') }
      : {}),
    ...(options.has('restore-point')
      ? { restorePoint: requiredOption(options, 'restore-point') }
      : {}),
    ...(source === undefined
      ? {}
      : { sourceKind: dumpSourced ? 'dump' : 'live' }),
    ...(options.has('dump') ? { dump: requiredOption(options, 'dump') } : {}),
    ...(options.has('scratch-database')
      ? { scratchDatabase: requiredOption(options, 'scratch-database') }
      : {}),
    acknowledgeDumpSource: booleanOption(options, 'acknowledge-dump-source'),
    ...(options.has('dump-source-reason')
      ? { dumpSourceReason: requiredOption(options, 'dump-source-reason') }
      : {}),
    ...(options.has('admission-policy')
      ? { admissionPolicy: requiredOption(options, 'admission-policy') }
      : {}),
    ...(options.has('waiver')
      ? { waiver: requiredOption(options, 'waiver') }
      : {}),
    ...(options.has('waiver-reason')
      ? { waiverReason: requiredOption(options, 'waiver-reason') }
      : {}),
  });
}

// Resolves the restored email outbox before dispatch resumes (ADR-0264,
// #2439). The default is a dry run; `--apply true` writes every cancellation
// in one transaction. Both modes require the held fence, the matching Restore
// point, and an explicit target on either tier.
/** @param {CliOptions} options */
async function emailRestoreRecoverCommand(options) {
  const actor = requiredOption(options, 'actor');
  const restorePoint = requiredOption(options, 'restore-point');
  const apply = booleanOption(options, 'apply');
  const discardMissingKey = booleanOption(options, 'discard-missing-key');
  /** @type {{ now: Date; source: 'process' | 'database' }} */
  let maintenanceClock;
  if (apply) {
    const safety = requireOperatorSafety(
      await prepareOperatorMutation('email:restore-recover', options),
    );
    if (safety.previewed) return;
    maintenanceClock = safety.maintenanceClock;
  } else {
    if (options.has('dry-run')) usageError();
    const requestedTarget = requiredOption(options, 'target');
    const target = await inspectOperatorDatabase(
      process.env.DATABASE_URL ?? '',
      'runtime',
    );
    requireTargetConfirmation(target.deployment, requestedTarget, true);
    maintenanceClock = effectiveMaintenanceTime(new Date(), target.databaseNow);
    console.error(formatOperatorTarget(target));
    console.error(
      `database source: selected=${selectedDatabaseConfigurationSource('email:restore-recover')}; DATABASE_URL=${databaseConfigurationSource('DATABASE_URL')}; CONTROL_PLANE_DATABASE_URL=${databaseConfigurationSource('CONTROL_PLANE_DATABASE_URL')}`,
    );
    if (options.has('actor')) {
      console.error('actor identity source: self-declared via --actor');
    }
  }
  await runCliCommand(emailRestoreRecoverDescriptor, {
    databaseUrl: process.env.DATABASE_URL ?? '',
    actor,
    restorePoint,
    apply,
    discardMissingKey,
    now: () => maintenanceClock.now,
  });
}

/** @param {CliOptions} options */
async function securityJournalReapplyCommand(options) {
  const requestedTarget = requiredOption(options, 'target');
  const apply = booleanOption(options, 'apply');
  const actor = requiredOption(options, 'actor');
  const since = requiredOption(options, 'since');
  if (options.has('dry-run')) usageError();
  if (apply) {
    const safety = requireOperatorSafety(
      await prepareOperatorMutation('restore:reapply', options),
    );
    if (safety.previewed) return;
  }
  const target = await inspectOperatorDatabase(
    process.env.DATABASE_URL ?? '',
    'runtime',
  );
  requireTargetConfirmation(target.deployment, requestedTarget, true);
  if (target.database !== 'aihub' && target.database !== 'aihub_sandbox') {
    usageError();
  }
  const payload = readFileSync(0, 'utf8');
  await runCliCommand(securityJournalReapplyDescriptor, {
    databaseUrl: process.env.DATABASE_URL ?? '',
    database: target.database,
    actor,
    since,
    apply,
    allowEmpty: booleanOption(options, 'allow-empty'),
    payload,
  });
}

// Deletes Avatar objects that no record names once they are old enough
// (ADR-0068). `--dry-run true` reports without deleting. The summary is one
// JSON line, and any failed public or staging delete makes the exit status
// non-zero so cron alerts on a partial run. Run it once per deployment.
/** @param {CliOptions} options */
async function sweepAvatarsCommand(options) {
  const dryRun = booleanOption(options, 'dry-run');
  const safety = requireOperatorSafety(
    await prepareOperatorMutation('avatar:sweep', options),
  );
  if (safety.previewed) return;

  const summary =
    /** @type {{ failed: number; stagingFailed: number; ceilingExceeded: boolean }} */ (
      await runCliCommand(avatarSweepDescriptor, {
        databaseUrl: process.env.DATABASE_URL ?? '',
        dryRun,
        now: () => safety.maintenanceClock.now,
        clockSource: safety.maintenanceClock.source,
        runtimeScope: requireAvatarDeployment(safety.target.deployment),
      })
    );
  if (summary.ceilingExceeded && !dryRun) {
    throw new Error('avatar sweep would delete more than one run may');
  }
  if (avatarSweepExitCode(summary) !== 0) {
    throw new Error('avatar sweep could not delete every eligible object');
  }
}

// The reviewed recovery path for a backlog the fail-closed sweep refuses.
// Both flags are checked before the database preflight: a vague "go ahead"
// cannot reach storage, and only the exact deployment the operator reviewed
// is allowed to drain. The scheduled sweep is unchanged.
/** @param {CliOptions} options */
async function recoverAvatarsCommand(options) {
  if (!booleanOption(options, 'reviewed')) usageError();
  const target = options.get('target');
  if (target !== 'production' && target !== 'sandbox') usageError();

  const safety = requireOperatorSafety(
    await prepareOperatorMutation('avatar:recover', options),
  );
  if (safety.previewed) return;

  const summary = /** @type {{ failed: number; stagingFailed: number }} */ (
    await runAvatarRecovery({
      databaseUrl: process.env.DATABASE_URL ?? '',
      scope: requireAvatarDeployment(safety.target.deployment),
      now: safety.maintenanceClock.now,
      clockSource: safety.maintenanceClock.source,
    })
  );
  if (summary.failed > 0 || summary.stagingFailed > 0) {
    throw new Error('avatar recovery had failed deletes; rerun the same scope');
  }
}

// Records a Notification Event for each API key expiring within 14 days and
// queues its email (ADR-0120). The summary is one JSON line of counts; a
// failure leaves the exit status non-zero so cron alerts. Run it daily.
/** @param {CliOptions} options */
async function sweepRegistrationsCommand(options) {
  booleanOption(options, 'dry-run');
  const safety = requireOperatorSafety(
    await prepareOperatorMutation('registrations:sweep', options),
  );
  if (safety.previewed) return;

  await runCliCommand(registrationsSweepDescriptor, {
    databaseUrl: process.env.DATABASE_URL ?? '',
    now: () => safety.maintenanceClock.now,
    clockSource: safety.maintenanceClock.source,
  });
}

/** @param {CliOptions} options */
async function sweepNotificationsCommand(options) {
  booleanOption(options, 'dry-run');
  const safety = await prepareOperatorMutation('notifications:sweep', options);
  if (safety?.previewed === true) return;

  await runCliCommand(notificationsSweepDescriptor, {
    databaseUrl: process.env.DATABASE_URL ?? '',
  });
}

/** @param {CliOptions} options */
async function sweepSpeakingAudioUploadsCommand(options) {
  const dryRun = booleanOption(options, 'dry-run');
  const safety = requireOperatorSafety(
    await prepareOperatorMutation('speaking:audio-upload-sweep', options),
  );
  if (safety.previewed) return;

  const summary = /** @type {{ failed: number; ceilingExceeded: boolean }} */ (
    await runCliCommand(speakingAudioUploadSweepDescriptor, {
      databaseUrl: process.env.DATABASE_URL ?? '',
      dryRun,
      now: () => safety.maintenanceClock.now,
      clockSource: safety.maintenanceClock.source,
    })
  );
  if (summary.ceilingExceeded) {
    throw new Error(
      'Speaking Audio upload sweep would delete more than one run may',
    );
  }
  if (summary.failed > 0) {
    throw new Error(
      'Speaking Audio upload sweep could not delete every object',
    );
  }
}

/** @param {CliOptions} options */
async function sweepWritingChartUploadsCommand(options) {
  const dryRun = booleanOption(options, 'dry-run');
  const safety = requireOperatorSafety(
    await prepareOperatorMutation('writing:chart-upload-sweep', options),
  );
  if (safety.previewed) return;

  const summary = /** @type {{ failed: number }} */ (
    await runCliCommand(writingChartUploadSweepDescriptor, {
      databaseUrl: process.env.DATABASE_URL ?? '',
      dryRun,
      now: () => safety.maintenanceClock.now,
      clockSource: safety.maintenanceClock.source,
    })
  );
  if (summary.failed > 0) {
    throw new Error('Writing chart upload sweep could not delete every object');
  }
}

/** @param {CliOptions} options */
async function revokeWritingChartCommand(options) {
  const url = requiredOption(options, 'url');
  const actorUsername = requiredOption(options, 'actor');
  const safety = requireOperatorSafety(
    await prepareOperatorMutation('writing:chart-revoke', options),
  );
  if (safety?.previewed) return;

  const environment =
    safety.target.deployment === 'test'
      ? runtimeDatabaseScope()
      : safety.target.deployment;
  if (environment !== 'production' && environment !== 'sandbox') usageError();
  let result;
  try {
    const revoke = await loadCliRunner(writingChartRevokeDescriptor);
    result = await revoke({
      databaseUrl: process.env.DATABASE_URL ?? '',
      environment,
      url,
      actorUsername,
    });
  } catch (error) {
    if (
      error instanceof Error &&
      ['INVALID_PUBLIC_URL', 'ACTOR_INVALID'].includes(errorCode(error) ?? '')
    ) {
      usageError();
    }
    throw error;
  }
  if (result.origin === 'failed') {
    throw new Error('Writing chart origin deletion failed');
  }
}

/** @param {string} command @param {CliOptions} options */
async function endUserErasureCommand(command, options) {
  /**
   * The scripts program does not load src/ types, so the client's fields read
   * as error types; this typed boundary gives them their declared shapes.
   * @param {import('../../src/cli/clients/operator/operator-end-user-erasure-client').OperatorEndUserErasureClient} client
   */
  const storesOf = (client) => ({
    store:
      /** @type {import('../../src/modules/privacy/application/end-user-erasure.port').EndUserErasureStore} */ (
        client.store
      ),
    steps:
      /** @type {import('../../src/modules/privacy/application/end-user-erasure-step-executors').EndUserErasureStoreSteps} */ (
        client.steps
      ),
    organizations:
      /** @type {import('../../src/cli/clients/operator/operator-end-user-erasure-client').OperatorEndUserErasureClient['organizations']} */ (
        client.organizations
      ),
  });
  const openClient = async () => {
    /** @type {import('../../src/cli/clients/operator/operator-end-user-erasure-client').OperatorEndUserErasureClientInput} */
    const input = {
      controlPlaneDatabaseUrl: erasureWorkflowDatabaseUrl(),
      runtimeDatabaseUrl: process.env.DATABASE_URL ?? '',
      runtimeScope: /** @type {'production' | 'sandbox'} */ (
        runtimeDatabaseScope()
      ),
    };
    return /** @type {import('../../src/cli/clients/operator/operator-end-user-erasure-client').OperatorEndUserErasureClient} */ (
      await runCliCommand(endUserErasureClientDescriptor, input)
    );
  };

  if (command === 'end-user:erase-sweep') {
    // The sweep erases in this tier's runtime database, which --target names,
    // and keeps its progress in the control plane, which is checked here.
    const workflow = await inspectOperatorDatabase(
      erasureWorkflowDatabaseUrl(),
      'control-plane',
    );
    requireControlPlaneDatabase(workflow.deployment);
    const safety = requireOperatorSafety(
      await prepareOperatorMutation('end-user:erase-sweep', options),
    );
    if (safety.previewed) return;
    const client = await openClient();
    try {
      const deployment = safety.target.deployment;
      const environment =
        /** @type {import('../../src/modules/privacy/domain/end-user-erasure-steps').ErasureEnvironment} */ (
          deployment === 'test' ? runtimeDatabaseScope() : deployment
        );
      const sweep = await loadCliRunner(endUserErasureSweepDescriptor);
      const { store, steps } = storesOf(client);
      await sweep({
        environment,
        worker: `cli:${process.pid}`,
        store,
        steps,
      });
      if (deployment === 'production') {
        await sweep({
          environment: 'control_plane',
          worker: `cli:${process.pid}`,
          store,
          steps,
        });
      }
    } finally {
      await client.close();
    }
    return;
  }

  const organizationId = requiredOption(options, 'organization');
  const endUserId = requiredOption(options, 'end-user');

  if (command === 'end-user:erase') {
    if (!booleanOption(options, 'reviewed')) usageError();
    const reason = requiredOption(options, 'reason');
    const actor = requiredOption(options, 'actor');
    const safety = requireOperatorSafety(
      await prepareOperatorMutation('end-user:erase', options),
    );
    if (safety.previewed) return;
    const client = await openClient();
    try {
      const start = await loadCliRunner(endUserErasureStartDescriptor);
      await start({
        store: storesOf(client).store,
        subject: { organizationId, endUserId },
        reason,
        actor,
        reviewed: true,
        organizationIsActive: async (organizationId) =>
          await storesOf(client).organizations.isActive(organizationId),
      });
    } finally {
      await client.close();
    }
    return;
  }
  if (command === 'end-user:erase-resume') {
    const safety = requireOperatorSafety(
      await prepareOperatorMutation('end-user:erase-resume', options),
    );
    if (safety.previewed) return;
    const actor = requiredOption(options, 'actor');
    const reason = requiredOption(options, 'reason');
    const client = await openClient();
    try {
      const resume = await loadCliRunner(endUserErasureResumeDescriptor);
      await resume({
        store: storesOf(client).store,
        subject: { organizationId, endUserId },
        actor,
        reason,
      });
    } finally {
      await client.close();
    }
    return;
  }
  if (command === 'end-user:erasure-status') {
    if (options.has('dry-run')) usageError();
    const client = await openClient();
    try {
      const status = await loadCliRunner(endUserErasureStatusDescriptor);
      await status({
        store: storesOf(client).store,
        subject: { organizationId, endUserId },
      });
    } finally {
      await client.close();
    }
    return;
  }
  if (command === 'end-user:erase-abandon') {
    const reason = requiredOption(options, 'reason');
    const actor = requiredOption(options, 'actor');
    const safety = requireOperatorSafety(
      await prepareOperatorMutation('end-user:erase-abandon', options),
    );
    if (safety.previewed) return;
    const client = await openClient();
    try {
      const abandon = await loadCliRunner(endUserErasureAbandonDescriptor);
      await abandon({
        store: storesOf(client).store,
        subject: { organizationId, endUserId },
        reason,
        actor,
      });
    } finally {
      await client.close();
    }
    return;
  }
}

/** @param {CliOptions} options */
async function pruneUsageCommand(options) {
  const dryRun = booleanOption(options, 'dry-run');
  const databaseUrl = process.env.DATABASE_URL ?? '';
  if (databaseUrl.trim().length === 0) {
    await runUsagePrune({ databaseUrl, dryRun });
    return;
  }
  const safety = requireOperatorSafety(
    await prepareOperatorMutation('usage:prune', options),
  );
  if (safety?.previewed) return;

  await runUsagePrune({
    databaseUrl,
    dryRun,
    ...(options.has('baseline')
      ? {
          baseline: await readSuppliedBaseline(
            requiredOption(options, 'baseline'),
            safety.target,
          ),
        }
      : {}),
    clock: () => safety.maintenanceClock.now,
    cutoffSource: safety.maintenanceClock.source,
  });
}

/** @param {CliOptions} options */
async function reportUsageCommand(options) {
  await runUsageReport({
    databaseUrl: process.env.DATABASE_URL ?? '',
    from: requiredOption(options, 'from'),
    to: requiredOption(options, 'to'),
  });
}

/** @param {CliOptions} options */
async function reportPublicApiMajorCommand(options) {
  try {
    await runCliCommand(publicApiMajorReportDescriptor, {
      databaseUrl: process.env.DATABASE_URL ?? '',
      // Startup already refused a scope that names no Environment.
      environment: runtimeDatabaseScope(),
      from: requiredOption(options, 'from'),
      to: requiredOption(options, 'to'),
    });
  } catch (error) {
    if (errorCode(error) === 'PUBLIC_API_MAJOR_REPORT_INVALID_WINDOW') {
      usageError();
    }
    throw error;
  }
}

/** @param {unknown} error */
function invalidBillingInput(error) {
  const code = errorCode(error);
  return (
    code === 'BILLING_INVALID_MONTH' ||
    code === 'BILLING_INVALID_ADJUSTMENT' ||
    code === 'BILLING_MONTH_NOT_ENDED'
  );
}

/** @param {unknown} error */
function errorCode(error) {
  if (!(error instanceof Error)) return undefined;
  /** @type {unknown} */
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

/** @template {CliRunner} T @param {CliRunnerDescriptor<T>} descriptor @param {Parameters<T>} args */
async function runBilling(descriptor, ...args) {
  try {
    return await runCliCommand(descriptor, ...args);
  } catch (error) {
    if (invalidBillingInput(error)) {
      usageError();
    }
    throw error;
  }
}

// billing:statement --month YYYY-MM [--org <id>] [--close true --actor <username>]
/** @param {CliOptions} options */
async function billingStatementCommand(options) {
  const close = booleanOption(options, 'close');
  if (close !== options.has('actor')) {
    usageError();
  }
  const input = {
    databaseUrl: process.env.DATABASE_URL ?? '',
    month: requiredOption(options, 'month'),
    ...(options.has('org')
      ? { organizationId: requiredOption(options, 'org') }
      : {}),
    ...(close ? { closeAs: requiredOption(options, 'actor') } : {}),
  };
  /** @type {OperatorDatabaseTarget | undefined} */
  let target;
  if (close) {
    const safety = await prepareOperatorMutation('billing:statement', options);
    if (safety?.previewed === true) return;
    target = safety?.target;
  }
  await runBilling(billingStatementDescriptor, {
    ...input,
    ...(options.has('baseline')
      ? {
          baseline: await readSuppliedBaseline(
            requiredOption(options, 'baseline'),
            target,
          ),
        }
      : {}),
  });
}

// billing:adjust --id <badj_ULID> --org <id> --month YYYY-MM --operation <id>
//   --requests <+/-n>
//   --reason <text> --actor <username>
//   (--request-ids <id,id> | --period-from <iso> --period-to <iso>)
/** @param {CliOptions} options */
async function billingAdjustCommand(options) {
  const byIds = options.has('request-ids');
  const byPeriod = options.has('period-from') || options.has('period-to');
  if (byIds === byPeriod) {
    usageError();
  }
  const rawRequests = requiredOption(options, 'requests');
  if (!/^[+-]?[1-9][0-9]{0,8}$/.test(rawRequests)) {
    usageError();
  }
  const input = {
    databaseUrl: process.env.DATABASE_URL ?? '',
    id: requiredOption(options, 'id'),
    organizationId: requiredOption(options, 'org'),
    month: requiredOption(options, 'month'),
    operation: requiredOption(options, 'operation'),
    requests: Number(rawRequests),
    reason: requiredOption(options, 'reason'),
    actor: requiredOption(options, 'actor'),
    corrects: byIds
      ? { requestIds: listOption(options, 'request-ids', '') }
      : {
          period: {
            from: requiredOption(options, 'period-from'),
            to: requiredOption(options, 'period-to'),
          },
        },
  };
  const safety = await prepareOperatorMutation('billing:adjust', options);
  if (safety?.previewed === true) return;
  await runBilling(billingAdjustDescriptor, {
    ...input,
    ...(options.has('baseline')
      ? {
          baseline: await readSuppliedBaseline(
            requiredOption(options, 'baseline'),
            safety?.target,
          ),
        }
      : {}),
  });
}

/** @type {import('./operator-safety.cjs').OperatorCliLock | undefined} */
let activeCliLock;

async function main() {
  const [/** @type {string | undefined} */ command, ...values] =
    process.argv.slice(2);
  const options = parseOptions(values);
  const /** @type {readonly string[] | undefined} */ declared =
      command === undefined || !Object.hasOwn(COMMAND_OPTIONS, command)
        ? undefined
        : COMMAND_OPTIONS[command];
  if (declared === undefined) {
    usageError();
  }
  const accepted = new Set([...declared, 'target', 'dry-run']);
  for (const name of options.keys()) {
    if (!accepted.has(name)) {
      usageError();
    }
  }
  if (
    !isMutatingCommand(command, options) &&
    command !== 'email:restore-recover' &&
    command !== 'restore:reapply' &&
    command !== 'email:undeliverable:list' &&
    command !== 'writing:embed-origin-list' &&
    command !== 'user:erasure-status' &&
    (options.has('target') || options.has('dry-run'))
  ) {
    usageError();
  }

  // Acquire the shared fail-fast lock before any command opens a DB pool (#560).
  activeCliLock = acquireOperatorCliLock({ command, env: process.env });

  if (command === 'org:create') {
    await createOrganization(options);
    return;
  }
  if (command === 'key:create') {
    await createKey(options);
    return;
  }
  if (command === 'key:revoke') {
    await revokeKey(options);
    return;
  }
  if (command === 'identity:set') {
    await setIdentity(options);
    return;
  }
  if (command === 'identity:release') {
    const organizationId = requiredOption(options, 'org');
    const actorUsername = requiredOption(options, 'actor');
    const safety = await prepareOperatorMutation('identity:release', options);
    if (safety?.previewed === true) return;
    const outcome = await runReleaseOrganizationIdentityIssuer({
      databaseUrl: controlPlaneDatabaseUrl(),
      organizationId,
      actorUsername,
    });
    if (outcome !== 'released') usageError();
    return;
  }
  if (command === 'idempotency:cleanup') {
    await cleanupIdempotency(options);
    return;
  }
  if (command === 'quota:reconcile') {
    await reconcileQuotaCommand(options);
    return;
  }
  if (command === 'redis:ttl-audit') {
    await auditRedisTtlCommand(options);
    return;
  }
  if (command === 'org:attach-owner') {
    await attachFirstOwnerCommand(options);
    return;
  }
  if (command === 'org:suspend') {
    await organizationStatusCommand(options, 'suspended');
    return;
  }
  if (command === 'org:restore') {
    await organizationStatusCommand(options, 'active');
    return;
  }
  if (command === 'operation:suspend' || command === 'operation:resume') {
    await operationSuspensionCommand(options, command === 'operation:suspend');
    return;
  }
  if (command === 'org:grant-entitlement') {
    await organizationGrantEntitlementCommand(options);
    return;
  }
  if (command === 'org:set-terms') {
    await organizationSetTermsCommand(options);
    return;
  }
  if (command === 'user:disable') {
    await userAccountStatusCommand(options, 'disabled');
    return;
  }
  if (command === 'user:restore') {
    await userAccountStatusCommand(options, 'active');
    return;
  }
  if (command === 'user:resend-verification') {
    await userResendVerificationCommand(options);
    return;
  }
  if (command === 'user:verification-report') {
    await userVerificationReportCommand(options);
    return;
  }
  if (command === 'user:close') {
    await userAccountClosureCommand(options);
    return;
  }
  if (command === 'user:erase') {
    await userAccountErasureCommand(options);
    return;
  }
  if (command === 'user:erasure-status') {
    await userAccountErasureStatusCommand(options);
    return;
  }
  if (
    command === 'end-user:erase' ||
    command === 'end-user:erase-resume' ||
    command === 'end-user:erase-abandon' ||
    command === 'end-user:erasure-status' ||
    command === 'end-user:erase-sweep'
  ) {
    await endUserErasureCommand(command, options);
    return;
  }
  if (command === 'email:undeliverable:list') {
    await undeliverableRecipientListCommand(options);
    return;
  }
  if (command === 'email:undeliverable:remove') {
    await undeliverableRecipientRemoveCommand(options);
    return;
  }
  if (command === 'mfa:reseal') {
    await resealMfaKeyringCommand(options);
    return;
  }
  if (command === 'mfa:key-status') {
    await mfaKeyStatusCommand(options);
    return;
  }
  if (command === 'email:undeliverable:rekey') {
    await undeliverableRecipientRekeyCommand(options);
    return;
  }
  if (command === 'writing:embed-origin-list') {
    await writingEmbedOriginListCommand(options);
    return;
  }
  if (command === 'writing:embed-origin-add') {
    await writingEmbedOriginAddCommand(options);
    return;
  }
  if (command === 'writing:embed-origin-remove') {
    await writingEmbedOriginRemoveCommand(options);
    return;
  }
  if (command === 'session:revoke-all-refresh') {
    await revokeAllRefreshSessionsCommand(options);
    return;
  }
  if (command === 'token:invalidate-all') {
    await invalidateAllOneTimeTokensCommand(options);
    return;
  }
  if (command === 'identity:cache-purge') {
    await purgeIdentityCacheCommand(options);
    return;
  }
  if (command === 'restore:evidence') {
    await restoreEvidenceCommand(options);
    return;
  }
  if (command === 'email:restore-recover') {
    await emailRestoreRecoverCommand(options);
    return;
  }
  if (command === 'restore:reapply') {
    await securityJournalReapplyCommand(options);
    return;
  }
  if (command === 'avatar:sweep') {
    await sweepAvatarsCommand(options);
    return;
  }
  if (command === 'avatar:recover') {
    await recoverAvatarsCommand(options);
    return;
  }
  if (command === 'speaking:audio-upload-sweep') {
    await sweepSpeakingAudioUploadsCommand(options);
    return;
  }
  if (command === 'registrations:sweep') {
    await sweepRegistrationsCommand(options);
    return;
  }
  if (command === 'notifications:sweep') {
    await sweepNotificationsCommand(options);
    return;
  }
  if (command === 'writing:chart-upload-sweep') {
    await sweepWritingChartUploadsCommand(options);
    return;
  }
  if (command === 'writing:chart-revoke') {
    await revokeWritingChartCommand(options);
    return;
  }
  if (
    command === 'writing:practice-dev-pause' ||
    command === 'writing:practice-dev-resume'
  ) {
    if (options.get('target') !== 'sandbox') usageError();
    const safety = requireOperatorSafety(
      await prepareOperatorMutation(command, options),
    );
    if (safety.previewed) return;
    const pause = command === 'writing:practice-dev-pause';
    await runCliCommand(writingPracticeDevControlDescriptor, {
      databaseUrl: process.env.DATABASE_URL ?? '',
      pause,
    });
    console.log(
      pause ? 'Writing Dev is paused.' : 'Writing Dev is authorized.',
    );
    return;
  }
  if (command === 'usage:prune') {
    await pruneUsageCommand(options);
    return;
  }
  if (command === 'usage:report') {
    await reportUsageCommand(options);
    return;
  }
  if (command === 'usage:major-report') {
    await reportPublicApiMajorCommand(options);
    return;
  }
  if (command === 'billing:statement') {
    await billingStatementCommand(options);
    return;
  }
  if (command === 'billing:adjust') {
    await billingAdjustCommand(options);
    return;
  }

  usageError();
}

// Runners throw configuration and store errors whose text names variables,
// never credential values — but a driver error outside that discipline is not
// under our control, so a URL carrying inline credentials is scrubbed before
// the line reaches operator stderr.
/** @param {unknown} error */
function describeFailure(error) {
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : 'unknown error';
  return message.replace(
    /[a-z][a-z0-9+.-]*:\/\/[^\s/]+:[^\s/]+@/gi,
    (url) => `${url.slice(0, url.indexOf('://') + 3)}***@`,
  );
}

const onCliSigint = () => {
  activeCliLock?.release();
  process.exit(130);
};
const onCliSigterm = () => {
  activeCliLock?.release();
  process.exit(143);
};
process.once('SIGINT', onCliSigint);
process.once('SIGTERM', onCliSigterm);

main()
  .catch(
    /** @param {Error & { code?: string }} error */
    (error) => {
      console.error(
        error instanceof Error && error.code === 'AUDIT_COMPLETION_FAILURE'
          ? 'Revocation outcome is unconfirmed: the request is audited, but completion could not be confirmed. After database recovery, rerun the same URL and actor; deletion is idempotent.'
          : `Command failed: ${describeFailure(error)}`,
      );
      process.exitCode = error instanceof CliUsageError ? 2 : 1;
    },
  )
  .finally(() => {
    process.removeListener('SIGINT', onCliSigint);
    process.removeListener('SIGTERM', onCliSigterm);
    activeCliLock?.release();
  });
