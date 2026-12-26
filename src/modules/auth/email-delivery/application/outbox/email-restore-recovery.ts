import type { EmailDeliveryKind } from '@/modules/auth/email-delivery/application/email-kind-handler.registry';

/** Resend keeps idempotency keys for 24 hours (ADR-0122). */
export const EMAIL_RESTORE_IDEMPOTENCY_SAFE_UNTIL_MS = 24 * 60 * 60 * 1000;

/**
 * Rows are classified before the lift and sent after it, so four hours of the
 * provider's retention stay as margin (ADR-0264).
 */
export const EMAIL_RESTORE_IDEMPOTENCY_WINDOW_MS = 20 * 60 * 60 * 1000;

export const EMAIL_RESTORE_TOKEN_BEARING_KINDS = [
  'verification_email',
  'password_reset_email',
  'organization_invite_email',
] as const satisfies readonly EmailDeliveryKind[];

export type EmailRestoreCancelReason =
  | 'restore_token_invalidated'
  | 'restore_idempotency_expired'
  | 'restore_key_unavailable';

export interface RestoredEmailDeliveryRow {
  readonly id: string;
  readonly kind: EmailDeliveryKind;
  readonly createdAt: Date;
  readonly providerMessageId: string | null;
  readonly payloadCiphertext: string | null;
}

interface RestoredEmailDeliveryDecisionBase {
  readonly id: string;
  readonly kind: EmailDeliveryKind;
}

export type RestoredEmailDeliveryDecision =
  | (RestoredEmailDeliveryDecisionBase & { readonly action: 'left_fenced' })
  | (RestoredEmailDeliveryDecisionBase & { readonly action: 'left_accepted' })
  | (RestoredEmailDeliveryDecisionBase & {
      readonly action: 'cancel';
      readonly reason: EmailRestoreCancelReason;
    })
  | (RestoredEmailDeliveryDecisionBase & {
      readonly action: 'blocked_missing_key';
      readonly keyVersion: string;
    })
  | (RestoredEmailDeliveryDecisionBase & { readonly action: 'left_queued' });

export interface ClassifyRestoredEmailOutboxInput {
  readonly rows: readonly RestoredEmailDeliveryRow[];
  readonly fenceTime: Date;
  readonly restorePoint: Date;
  readonly now: Date;
  readonly retainedKeyVersions: readonly string[];
  readonly discardMissingKey: boolean;
}

export interface RestoredEmailOutboxPlan {
  readonly decisions: readonly RestoredEmailDeliveryDecision[];
  readonly missingKeyVersions: readonly string[];
}

/**
 * The key id inside a self-describing payload envelope, matching the SQL the
 * key-retention check uses (`split_part(payload_ciphertext, '.', 2)` for a
 * `v1`/`v2` envelope). `null` means the ciphertext does not name a key version.
 */
export function emailPayloadKeyVersion(
  ciphertext: string | null,
): string | null {
  if (ciphertext === null) return null;
  const [version, keyId] = ciphertext.split('.');
  if (
    (version !== 'v1' && version !== 'v2') ||
    keyId === undefined ||
    keyId === ''
  ) {
    return null;
  }
  return keyId;
}

/**
 * Classifies every restored `queued` row by the first rule that matches
 * (ADR-0264, #2439). The caller supplies the clock and the keyring, so the
 * decision is pure and testable without a database.
 */
export function classifyRestoredEmailOutbox(
  input: ClassifyRestoredEmailOutboxInput,
): RestoredEmailOutboxPlan {
  const tokenBearing = new Set<string>(EMAIL_RESTORE_TOKEN_BEARING_KINDS);
  const retained = new Set(input.retainedKeyVersions);
  const idempotencyExpired =
    input.now.getTime() - input.restorePoint.getTime() >=
    EMAIL_RESTORE_IDEMPOTENCY_WINDOW_MS;
  const missingKeyVersions = new Set<string>();
  const decisions = input.rows.map((row): RestoredEmailDeliveryDecision => {
    const base: { readonly id: string; readonly kind: EmailDeliveryKind } = {
      id: row.id,
      kind: row.kind,
    };
    if (row.createdAt.getTime() >= input.fenceTime.getTime()) {
      return { ...base, action: 'left_fenced' };
    }
    if (row.providerMessageId !== null) {
      return { ...base, action: 'left_accepted' };
    }
    if (tokenBearing.has(row.kind)) {
      return { ...base, action: 'cancel', reason: 'restore_token_invalidated' };
    }
    if (idempotencyExpired) {
      return {
        ...base,
        action: 'cancel',
        reason: 'restore_idempotency_expired',
      };
    }
    const keyVersion = emailPayloadKeyVersion(row.payloadCiphertext);
    if (keyVersion !== null && !retained.has(keyVersion)) {
      missingKeyVersions.add(keyVersion);
      return input.discardMissingKey
        ? { ...base, action: 'cancel', reason: 'restore_key_unavailable' }
        : { ...base, action: 'blocked_missing_key', keyVersion };
    }
    return { ...base, action: 'left_queued' };
  });
  return {
    decisions,
    missingKeyVersions: [...missingKeyVersions].sort(),
  };
}

export function emailRestoreSafeUntil(restorePoint: Date): Date {
  return new Date(
    restorePoint.getTime() + EMAIL_RESTORE_IDEMPOTENCY_SAFE_UNTIL_MS,
  );
}
