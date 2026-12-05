import { internalError } from '@/common/errors/app-error';
import type { AuthMfaCipherPort } from './auth-mfa-repository.port';
import type {
  MfaKeyReference,
  MfaKeyringRepositoryPort,
} from './mfa-keyring.port';

export const MFA_RESEAL_BATCH_SIZE = 100;

export interface MfaResealSummary {
  readonly targetKeyId: string;
  readonly scanned: number;
  readonly resealed: number;
  readonly changed: number;
  readonly unreadable: number;
  /**
   * Rows still sealed under any other key after the pass: the unreadable
   * ones, plus anything another instance wrote under a retired key during the
   * run. A non-zero value is a failed run.
   */
  readonly remaining: number;
  readonly dryRun: boolean;
}

export type MfaResealProgress = Omit<MfaResealSummary, 'remaining'>;

export type MfaResealOutcome =
  | { readonly kind: 'refused'; readonly currentKeyId: string }
  | { readonly kind: 'completed'; readonly summary: MfaResealSummary }
  | { readonly kind: 'interrupted'; readonly summary: MfaResealProgress };

export interface MfaKeyStatus {
  readonly currentKeyId: string;
  readonly loadedKeyIds: readonly string[];
  readonly references: readonly (MfaKeyReference & {
    readonly loaded: boolean;
  })[];
}

/**
 * Re-seals every pending and enabled factor that does not yet point at
 * `targetKeyId`, in bounded batches ordered by factor ID. The target must be
 * the loaded current key, which is what the operator switched before running
 * the command. A single ordered pass can neither loop on an unreadable row nor
 * miss a resealed one; repeating the command after a crash or a partial run
 * picks up exactly the rows left behind. Only key IDs that already had
 * references at the start are re-sealed, so a key switch during the run cannot
 * pull factors back onto an older or compromised key.
 */
export async function resealMfaFactors(input: {
  readonly repository: MfaKeyringRepositoryPort;
  readonly cipher: AuthMfaCipherPort;
  readonly targetKeyId: string;
  readonly batchSize?: number;
  readonly dryRun?: boolean;
}): Promise<MfaResealOutcome> {
  const currentKeyId = input.cipher.currentKeyId;
  if (input.targetKeyId !== currentKeyId) {
    return { kind: 'refused', currentKeyId };
  }

  const batchSize = input.batchSize ?? MFA_RESEAL_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw internalError('MFA reseal batch size is invalid');
  }
  const dryRun = input.dryRun === true;
  let afterFactorId = '';
  let scanned = 0;
  let resealed = 0;
  let changed = 0;
  let unreadable = 0;
  let remaining = 0;

  try {
    const sourceKeyIds = new Set(
      (await input.repository.keyReferences()).map(
        (reference) => reference.keyId,
      ),
    );
    for (;;) {
      const batch = await input.repository.listFactorsOutsideKey({
        keyId: input.targetKeyId,
        afterFactorId,
        limit: batchSize,
      });
      if (batch.length === 0) break;

      for (const factor of batch) {
        afterFactorId = factor.factorId;
        if (!sourceKeyIds.has(factor.keyId)) continue;
        scanned += 1;
        let sealed: { readonly keyId: string; readonly ciphertext: string };
        try {
          sealed = input.cipher.encrypt(
            input.cipher.decrypt(factor.keyId, factor.ciphertext, factor),
            factor,
          );
        } catch {
          unreadable += 1;
          continue;
        }
        if (dryRun) continue;
        const replaced = await input.repository.resealFactor({
          factorId: factor.factorId,
          sourceKeyId: factor.keyId,
          sourceCiphertext: factor.ciphertext,
          keyId: sealed.keyId,
          ciphertext: sealed.ciphertext,
        });
        if (replaced) resealed += 1;
        else changed += 1;
      }
    }

    remaining = await input.repository.countFactorsOutsideKey(
      input.targetKeyId,
    );
  } catch {
    return {
      kind: 'interrupted',
      summary: {
        targetKeyId: input.targetKeyId,
        scanned,
        resealed,
        changed,
        unreadable,
        dryRun,
      },
    };
  }

  return {
    kind: 'completed',
    summary: {
      targetKeyId: input.targetKeyId,
      scanned,
      resealed,
      changed,
      unreadable,
      remaining,
      dryRun,
    },
  };
}

export async function readMfaKeyStatus(input: {
  readonly repository: MfaKeyringRepositoryPort;
  readonly cipher: AuthMfaCipherPort;
}): Promise<MfaKeyStatus> {
  const loadedKeyIds = [...input.cipher.keyIds];
  const loaded = new Set(loadedKeyIds);
  const references = await input.repository.keyReferences();
  return {
    currentKeyId: input.cipher.currentKeyId,
    loadedKeyIds,
    references: [...references]
      .sort((left, right) => left.keyId.localeCompare(right.keyId))
      .map((reference) => ({
        ...reference,
        loaded: loaded.has(reference.keyId),
      })),
  };
}
