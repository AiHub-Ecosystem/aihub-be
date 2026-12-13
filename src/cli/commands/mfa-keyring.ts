import process from 'node:process';

import { createOperatorAuthClient } from '@/cli/clients/operator/operator-auth-client';
import { internalError } from '@/common/errors/app-error';
import {
  type AuthMfaCipherPort,
  MFA_RESEAL_BATCH_SIZE,
  type MfaKeyStatus,
  type MfaKeyringRepositoryPort,
  type MfaResealOutcome,
  createOperatorMfaCipher,
  createOperatorMfaKeyringRepository,
  readMfaKeyStatus,
  resealMfaFactors,
} from '@/modules/auth/public/mfa-keyring';

export interface MfaResealCliInput {
  readonly databaseUrl: string;
  readonly targetKeyId: string;
  readonly batchSize?: number;
  readonly dryRun?: boolean;
  readonly repository?: MfaKeyringRepositoryPort;
  readonly cipher?: AuthMfaCipherPort;
  readonly emit?: (line: string) => void;
}

export interface MfaKeyStatusCliInput {
  readonly databaseUrl: string;
  readonly repository?: MfaKeyringRepositoryPort;
  readonly cipher?: AuthMfaCipherPort;
  readonly emit?: (line: string) => void;
}

function operatorCipher(): AuthMfaCipherPort {
  return createOperatorMfaCipher({
    source: process.env['AIHUB_RUNTIME_SECRET_SOURCE'],
    secretsFile: process.env['AIHUB_AUTH_MFA_SECRETS_FILE'],
    values: process.env,
  });
}

async function withRepository<Result>(
  input: {
    readonly databaseUrl: string;
    readonly repository?: MfaKeyringRepositoryPort;
  },
  operation: (repository: MfaKeyringRepositoryPort) => Promise<Result>,
): Promise<Result> {
  const repository =
    input.repository ??
    createOperatorMfaKeyringRepository(
      await createOperatorAuthClient(input.databaseUrl, 'runtime'),
    );
  let result: Result;
  try {
    result = await operation(repository);
  } catch (error) {
    // Preserve the operation error; a close failure must not replace it (#2294).
    await repository.close().catch(() => undefined);
    throw error;
  }
  await repository.close();
  return result;
}

function resealFailed(summary: {
  readonly unreadable: number;
  readonly remaining: number;
  readonly dryRun: boolean;
}): boolean {
  return summary.unreadable > 0 || (!summary.dryRun && summary.remaining > 0);
}

function resealSummaryFields(summary: {
  readonly targetKeyId: string;
  readonly scanned: number;
  readonly resealed: number;
  readonly changed: number;
  readonly unreadable: number;
  readonly dryRun: boolean;
}): Record<string, unknown> {
  return {
    target_key_id: summary.targetKeyId,
    scanned: summary.scanned,
    resealed: summary.resealed,
    changed: summary.changed,
    unreadable: summary.unreadable,
    dry_run: summary.dryRun,
  };
}

/**
 * The target is the loaded current key; the repository conditionally replaces
 * only the key ID and ciphertext (ADR-0233).
 */
export async function runMfaResealCommand(
  input: MfaResealCliInput,
): Promise<MfaResealOutcome> {
  const emit = input.emit ?? console.log;
  const cipher = input.cipher ?? operatorCipher();
  const outcome = await withRepository(input, async (repository) =>
    resealMfaFactors({
      repository,
      cipher,
      targetKeyId: input.targetKeyId,
      batchSize: input.batchSize ?? MFA_RESEAL_BATCH_SIZE,
      dryRun: input.dryRun === true,
    }),
  );
  if (outcome.kind === 'refused') {
    throw internalError(
      'mfa:reseal refused: --target is not the loaded current key',
    );
  }
  if (outcome.kind === 'interrupted') {
    const summary = outcome.summary;
    emit(
      JSON.stringify({
        event: 'mfa_reseal',
        status: 'incomplete',
        ...resealSummaryFields(summary),
      }),
    );
    throw internalError(
      `mfa:reseal interrupted after ${summary.scanned} factor(s); rerun to resume`,
    );
  }
  const summary = outcome.summary;
  emit(
    JSON.stringify({
      event: 'mfa_reseal',
      status: resealFailed(summary)
        ? 'failed'
        : summary.dryRun
          ? 'preview'
          : 'ok',
      ...resealSummaryFields(summary),
      remaining: summary.remaining,
    }),
  );
  if (resealFailed(summary)) {
    throw internalError(
      `mfa:reseal left ${summary.remaining} factor(s) outside the target key; fix unreadable rows or confirm the current key and rerun`,
    );
  }
  return outcome;
}

/** Reports factor references per key without returning any factor data. */
export async function runMfaKeyStatusCommand(
  input: MfaKeyStatusCliInput,
): Promise<MfaKeyStatus> {
  const emit = input.emit ?? console.log;
  const cipher = input.cipher ?? operatorCipher();
  const status = await withRepository(input, async (repository) =>
    readMfaKeyStatus({ repository, cipher }),
  );
  emit(
    JSON.stringify({
      event: 'mfa_key_status',
      current_key_id: status.currentKeyId,
      loaded_key_ids: status.loadedKeyIds,
      unloaded_reference_count: status.references.filter(
        (reference) => !reference.loaded,
      ).length,
      keys: status.references.map((reference) => ({
        key_id: reference.keyId,
        loaded: reference.loaded,
        pending: reference.pending,
        enabled: reference.enabled,
      })),
    }),
  );
  return status;
}
