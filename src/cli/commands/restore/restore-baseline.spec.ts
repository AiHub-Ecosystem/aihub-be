import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import { RestoreBaselineError } from './restore-baseline';
import {
  parseRestoreBaseline,
  parseRestoreBaselineText,
  windowFromRestorePoint,
} from './restore-baseline-parser';

/** The baseline error code a call refuses with, or `none` when it did not throw. */
function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof RestoreBaselineError ? error.code : 'not-baseline';
  }
  return 'none';
}

describe('parseRestoreBaseline', () => {
  it('round-trips the documented shape', () => {
    expect(parseRestoreBaseline(exampleBaseline())).toEqual(exampleBaseline());
  });

  it('refuses an unsupported schema version', () => {
    expect(
      refusal(() =>
        parseRestoreBaseline(exampleBaseline({ schemaVersion: 99 })),
      ),
    ).toBe('RESTORE_BASELINE_SCHEMA_UNSUPPORTED');
  });

  it('refuses a missing section instead of reading it as empty', () => {
    const value: Record<string, unknown> = { ...exampleBaseline() };
    delete value['billing'];
    expect(refusal(() => parseRestoreBaseline(value))).toBe(
      'RESTORE_BASELINE_INVALID',
    );
  });

  it('refuses a truncated document', () => {
    expect(
      refusal(() => parseRestoreBaselineText('{"schemaVersion": 1, "source":')),
    ).toBe('RESTORE_BASELINE_INVALID');
  });

  it('refuses an idempotency key that is not a SHA-256 hex digest', () => {
    const baseline = exampleBaseline();
    expect(
      refusal(() =>
        parseRestoreBaseline({
          ...baseline,
          idempotency: {
            ...baseline.idempotency,
            rows: [{ ...baseline.idempotency.rows[0], keySha256: 'raw-key' }],
          },
        }),
      ),
    ).toBe('RESTORE_BASELINE_INVALID');
  });
});

describe('windowFromRestorePoint', () => {
  it('spans the Restore point to the capture moment', () => {
    expect(
      windowFromRestorePoint(
        '2026-12-20T09:00:00.000Z',
        '2026-12-20T10:00:00.000Z',
      ),
    ).toEqual({
      from: '2026-12-20T09:00:00.000Z',
      to: '2026-12-20T10:00:00.000Z',
    });
  });

  it('refuses a Restore point after the capture', () => {
    expect(
      refusal(() =>
        windowFromRestorePoint(
          '2026-12-20T11:00:00.000Z',
          '2026-12-20T10:00:00.000Z',
        ),
      ),
    ).toBe('RESTORE_BASELINE_INVALID');
  });
});
