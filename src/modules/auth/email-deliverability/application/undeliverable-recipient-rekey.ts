import { internalError } from '@/common/errors/app-error';

/**
 * Operator re-keying of active Undeliverable Recipient listings (#2307,
 * ADR-0234). The repository is the persistence seam; this service owns the
 * pass policy: the target must be the loaded current key, source versions are
 * snapshotted at the start so a key switch during the run can never pull a
 * listing backwards onto a retired version, rows are scanned once in id
 * order, and an interruption still reports the counts gathered so far.
 */
const REKEY_BATCH_SIZE = 100;

export interface RekeyableListing {
  readonly id: string;
  readonly keyVersion: string;
  readonly addressCiphertext: string;
  readonly addressHmac: string;
}

export type RekeyActiveOutcome = 'rekeyed' | 'changed' | 'duplicate_active';

/** One key version and how many of its listings are active and closed. */
export interface RekeyKeyReference {
  readonly keyVersion: string;
  readonly active: number;
  readonly closed: number;
}

export interface ListActiveOutsideKeyInput {
  readonly keyId: string;
  readonly afterId: string;
  readonly limit: number;
}

export interface RekeyActiveInput {
  readonly id: string;
  readonly sourceKeyVersion: string;
  readonly sourceCiphertext: string;
  readonly sourceHmac: string;
  readonly keyVersion: string;
  readonly addressHmac: string;
  readonly addressCiphertext: string;
}

export interface UndeliverableRecipientRekeyRepository {
  keyReferences(): Promise<readonly RekeyKeyReference[]>;
  listActiveOutsideKey(
    input: ListActiveOutsideKeyInput,
  ): Promise<readonly RekeyableListing[]>;
  countActiveOutsideKey(keyId: string): Promise<number>;
  rekeyActive(input: RekeyActiveInput): Promise<RekeyActiveOutcome>;
}

export interface RekeySummary {
  readonly targetKeyId: string;
  readonly scanned: number;
  readonly rekeyed: number;
  readonly changed: number;
  readonly duplicateActive: number;
  readonly duplicateActiveIds: readonly string[];
  readonly unreadable: number;
  readonly dryRun: boolean;
}

export type RekeyOutcome =
  | { readonly kind: 'refused'; readonly currentKeyId: string }
  | {
      readonly kind: 'completed';
      readonly summary: RekeySummary & { readonly remaining: number };
    }
  | {
      readonly kind: 'interrupted';
      readonly summary: RekeySummary;
      readonly cause: unknown;
    };

export async function rekeyUndeliverableRecipients(input: {
  readonly repository: UndeliverableRecipientRekeyRepository;
  readonly currentKeyId: string;
  readonly toKey: string;
  readonly decrypt: (ciphertext: string) => string;
  readonly fingerprint: (address: string) => string;
  readonly seal: (address: string) => string;
  readonly batchSize?: number;
  readonly dryRun?: boolean;
}): Promise<RekeyOutcome> {
  if (input.toKey !== input.currentKeyId) {
    return { kind: 'refused', currentKeyId: input.currentKeyId };
  }
  const batchSize = input.batchSize ?? REKEY_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw internalError('Undeliverable Recipient rekey batch size is invalid');
  }
  const dryRun = input.dryRun === true;
  let afterId = '';
  let scanned = 0;
  let rekeyed = 0;
  let changed = 0;
  let duplicateActive = 0;
  const duplicateActiveIds: string[] = [];
  let unreadable = 0;
  const summary = (): RekeySummary => ({
    targetKeyId: input.toKey,
    scanned,
    rekeyed,
    changed,
    duplicateActive,
    duplicateActiveIds: [...duplicateActiveIds],
    unreadable,
    dryRun,
  });
  try {
    const sourceKeyVersions = new Set(
      (await input.repository.keyReferences()).map((r) => r.keyVersion),
    );
    for (;;) {
      const batch = await input.repository.listActiveOutsideKey({
        keyId: input.toKey,
        afterId,
        limit: batchSize,
      });
      if (batch.length === 0) break;
      for (const listing of batch) {
        afterId = listing.id;
        if (!sourceKeyVersions.has(listing.keyVersion)) continue;
        scanned += 1;
        let address: string;
        let targetHmac: string;
        let sealed: string;
        try {
          address = input.decrypt(listing.addressCiphertext);
          targetHmac = input.fingerprint(address);
          sealed = input.seal(address);
        } catch {
          unreadable += 1;
          continue;
        }
        if (dryRun) continue;
        const outcome = await input.repository.rekeyActive({
          id: listing.id,
          sourceKeyVersion: listing.keyVersion,
          sourceCiphertext: listing.addressCiphertext,
          sourceHmac: listing.addressHmac,
          keyVersion: input.toKey,
          addressHmac: targetHmac,
          addressCiphertext: sealed,
        });
        if (outcome === 'rekeyed') rekeyed += 1;
        else if (outcome === 'duplicate_active') {
          duplicateActive += 1;
          duplicateActiveIds.push(listing.id);
        } else changed += 1;
      }
    }
    const remaining = await input.repository.countActiveOutsideKey(input.toKey);
    return {
      kind: 'completed',
      summary: { ...summary(), remaining },
    };
  } catch (cause) {
    return {
      kind: 'interrupted',
      summary: summary(),
      cause,
    };
  }
}
