import {
  EMAIL_RESTORE_IDEMPOTENCY_SAFE_UNTIL_MS,
  EMAIL_RESTORE_TOKEN_BEARING_KINDS,
  type RestoredEmailDeliveryRow,
  classifyRestoredEmailOutbox,
  emailPayloadKeyVersion,
  emailRestoreSafeUntil,
} from './email-restore-recovery';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RESTORE_POINT = new Date('2026-12-20T09:00:00.000Z');
const FENCE_TIME = new Date('2026-12-20T09:10:00.000Z');
const NOW = new Date('2026-12-20T10:00:00.000Z');
const CURRENT_KEY = 'key-2026-12';
const MISSING_KEY = 'key-2026-10';
const VALID_CIPHERTEXT = `v2.${CURRENT_KEY}.iv.tag`;
const MISSING_CIPHERTEXT = `v2.${MISSING_KEY}.iv.tag`;

function row(
  overrides: Partial<RestoredEmailDeliveryRow> & { readonly id: string },
): RestoredEmailDeliveryRow {
  return {
    kind: 'password_changed_notification',
    createdAt: new Date(RESTORE_POINT.getTime() - HOUR),
    providerMessageId: null,
    payloadCiphertext: VALID_CIPHERTEXT,
    ...overrides,
  };
}

function classify(
  rows: readonly RestoredEmailDeliveryRow[],
  options: {
    readonly now?: Date;
    readonly retainedKeyVersions?: readonly string[];
    readonly discardMissingKey?: boolean;
  } = {},
) {
  return classifyRestoredEmailOutbox({
    rows,
    fenceTime: FENCE_TIME,
    restorePoint: RESTORE_POINT,
    now: options.now ?? NOW,
    retainedKeyVersions: options.retainedKeyVersions ?? [CURRENT_KEY],
    discardMissingKey: options.discardMissingKey ?? false,
  });
}

describe('classifyRestoredEmailOutbox', () => {
  it('leaves rows created at or after the fence time alone (rule 1)', () => {
    const plan = classify([
      row({ id: 'edr_at_fence', createdAt: FENCE_TIME }),
      row({
        id: 'edr_after_fence',
        createdAt: new Date(FENCE_TIME.getTime() + 1),
      }),
      row({
        id: 'edr_before_fence',
        kind: 'verification_email',
        createdAt: new Date(FENCE_TIME.getTime() - 1),
      }),
    ]);

    expect(plan.decisions).toEqual([
      {
        id: 'edr_at_fence',
        kind: 'password_changed_notification',
        action: 'left_fenced',
      },
      {
        id: 'edr_after_fence',
        kind: 'password_changed_notification',
        action: 'left_fenced',
      },
      {
        id: 'edr_before_fence',
        kind: 'verification_email',
        action: 'cancel',
        reason: 'restore_token_invalidated',
      },
    ]);
  });

  it('leaves an accepted row alone and reports it, ahead of token and key rules (rule 2)', () => {
    const plan = classify([
      row({
        id: 'edr_accepted',
        kind: 'verification_email',
        providerMessageId: 'msg_123',
        payloadCiphertext: MISSING_CIPHERTEXT,
      }),
      row({
        id: 'edr_accepted_after_fence',
        providerMessageId: 'msg_456',
        createdAt: new Date(FENCE_TIME.getTime() + MINUTE),
      }),
    ]);

    expect(plan.decisions).toEqual([
      {
        id: 'edr_accepted',
        kind: 'verification_email',
        action: 'left_accepted',
      },
      {
        id: 'edr_accepted_after_fence',
        kind: 'password_changed_notification',
        action: 'left_fenced',
      },
    ]);
    expect(plan.missingKeyVersions).toEqual([]);
  });

  it.each(EMAIL_RESTORE_TOKEN_BEARING_KINDS)(
    'cancels token-bearing %s with restore_token_invalidated (rule 3)',
    (kind) => {
      const plan = classify([row({ id: `edr_${kind}`, kind })]);

      expect(plan.decisions).toEqual([
        {
          id: `edr_${kind}`,
          kind,
          action: 'cancel',
          reason: 'restore_token_invalidated',
        },
      ]);
    },
  );

  it('cancels token-bearing rows ahead of the expiry window and without their key (rules 3 before 4 and 5)', () => {
    const plan = classify(
      [
        row({
          id: 'edr_token_expired',
          kind: 'password_reset_email',
          payloadCiphertext: MISSING_CIPHERTEXT,
        }),
        row({
          id: 'edr_token_missing_key',
          kind: 'organization_invite_email',
          payloadCiphertext: MISSING_CIPHERTEXT,
        }),
      ],
      { now: new Date(RESTORE_POINT.getTime() + 20 * HOUR) },
    );

    expect(plan.decisions).toEqual([
      {
        id: 'edr_token_expired',
        kind: 'password_reset_email',
        action: 'cancel',
        reason: 'restore_token_invalidated',
      },
      {
        id: 'edr_token_missing_key',
        kind: 'organization_invite_email',
        action: 'cancel',
        reason: 'restore_token_invalidated',
      },
    ]);
    expect(plan.missingKeyVersions).toEqual([]);
  });

  it('expires a non-token row at exactly 20 hours and keeps it just before (rule 4)', () => {
    const before = classify([row({ id: 'edr_queued' })], {
      now: new Date(RESTORE_POINT.getTime() + 20 * HOUR - 1),
    });
    const at = classify([row({ id: 'edr_expired' })], {
      now: new Date(RESTORE_POINT.getTime() + 20 * HOUR),
    });

    expect(before.decisions).toEqual([
      {
        id: 'edr_queued',
        kind: 'password_changed_notification',
        action: 'left_queued',
      },
    ]);
    expect(at.decisions).toEqual([
      {
        id: 'edr_expired',
        kind: 'password_changed_notification',
        action: 'cancel',
        reason: 'restore_idempotency_expired',
      },
    ]);
  });

  it('expires a missing-key row at 20 hours without reporting the key (rule 4 before 5)', () => {
    const plan = classify(
      [row({ id: 'edr_expired', payloadCiphertext: MISSING_CIPHERTEXT })],
      { now: new Date(RESTORE_POINT.getTime() + 20 * HOUR) },
    );

    expect(plan.decisions).toEqual([
      {
        id: 'edr_expired',
        kind: 'password_changed_notification',
        action: 'cancel',
        reason: 'restore_idempotency_expired',
      },
    ]);
    expect(plan.missingKeyVersions).toEqual([]);
  });

  it('blocks a missing payload key and names each version, sorted and distinct (rule 5)', () => {
    const plan = classify([
      row({ id: 'edr_missing_a', payloadCiphertext: MISSING_CIPHERTEXT }),
      row({ id: 'edr_missing_b', payloadCiphertext: MISSING_CIPHERTEXT }),
      row({
        id: 'edr_missing_other',
        payloadCiphertext: 'v1.aaa-missing.iv.tag',
      }),
    ]);

    expect(plan.decisions).toEqual([
      {
        id: 'edr_missing_a',
        kind: 'password_changed_notification',
        action: 'blocked_missing_key',
        keyVersion: MISSING_KEY,
      },
      {
        id: 'edr_missing_b',
        kind: 'password_changed_notification',
        action: 'blocked_missing_key',
        keyVersion: MISSING_KEY,
      },
      {
        id: 'edr_missing_other',
        kind: 'password_changed_notification',
        action: 'blocked_missing_key',
        keyVersion: 'aaa-missing',
      },
    ]);
    expect(plan.missingKeyVersions).toEqual(['aaa-missing', MISSING_KEY]);
  });

  it('cancels a missing-key row with restore_key_unavailable when discarding', () => {
    const plan = classify(
      [row({ id: 'edr_discard', payloadCiphertext: MISSING_CIPHERTEXT })],
      { discardMissingKey: true },
    );

    expect(plan.decisions).toEqual([
      {
        id: 'edr_discard',
        kind: 'password_changed_notification',
        action: 'cancel',
        reason: 'restore_key_unavailable',
      },
    ]);
    expect(plan.missingKeyVersions).toEqual([MISSING_KEY]);
  });

  it('leaves a row queued when its key is retained or the ciphertext names none (rule 6)', () => {
    const plan = classify([
      row({ id: 'edr_v1', payloadCiphertext: `v1.${CURRENT_KEY}.iv.tag` }),
      row({ id: 'edr_no_version', payloadCiphertext: 'opaque-ciphertext' }),
      row({ id: 'edr_null', payloadCiphertext: null }),
    ]);

    expect(plan.decisions.map(({ action }) => action)).toEqual([
      'left_queued',
      'left_queued',
      'left_queued',
    ]);
    expect(plan.missingKeyVersions).toEqual([]);
  });

  it('applies the first matching rule to every row in one plan', () => {
    const plan = classify([
      row({ id: 'edr_1', createdAt: FENCE_TIME, kind: 'verification_email' }),
      row({
        id: 'edr_2',
        providerMessageId: 'msg_1',
        kind: 'verification_email',
      }),
      row({ id: 'edr_3', kind: 'verification_email' }),
      row({ id: 'edr_4', payloadCiphertext: MISSING_CIPHERTEXT }),
      row({ id: 'edr_5', payloadCiphertext: VALID_CIPHERTEXT }),
    ]);

    expect(plan.decisions.map(({ id, action }) => [id, action])).toEqual([
      ['edr_1', 'left_fenced'],
      ['edr_2', 'left_accepted'],
      ['edr_3', 'cancel'],
      ['edr_4', 'blocked_missing_key'],
      ['edr_5', 'left_queued'],
    ]);
  });
});

describe('emailRestoreSafeUntil', () => {
  it('is the Restore point plus 24 hours', () => {
    expect(emailRestoreSafeUntil(RESTORE_POINT)).toEqual(
      new Date(RESTORE_POINT.getTime() + 24 * HOUR),
    );
    expect(EMAIL_RESTORE_IDEMPOTENCY_SAFE_UNTIL_MS).toBe(24 * HOUR);
  });
});

describe('emailPayloadKeyVersion', () => {
  it('reads the key id of a v1 or v2 envelope', () => {
    expect(emailPayloadKeyVersion('v2.key-a.iv.tag')).toBe('key-a');
    expect(emailPayloadKeyVersion('v1.key-b.iv.tag')).toBe('key-b');
  });

  it('returns null for a ciphertext that names no key version', () => {
    expect(emailPayloadKeyVersion(null)).toBeNull();
    expect(emailPayloadKeyVersion('')).toBeNull();
    expect(emailPayloadKeyVersion('opaque')).toBeNull();
    expect(emailPayloadKeyVersion('v2..iv.tag')).toBeNull();
    expect(emailPayloadKeyVersion('v3.key-a.iv.tag')).toBeNull();
  });
});
