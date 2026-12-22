import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import {
  RESTORE_BASELINE_LIMITS,
  RestoreBaselineError,
} from './restore-baseline';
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

  it('binds the window to the Restore point and keeps it ordered', () => {
    const baseline = exampleBaseline();
    for (const window of [
      { from: '2026-12-20T08:00:00.000Z', to: baseline.window.to },
      { from: baseline.window.from, to: '2026-12-20T08:30:00.000Z' },
    ]) {
      expect(refusal(() => parseRestoreBaseline({ ...baseline, window }))).toBe(
        'RESTORE_BASELINE_INVALID',
      );
    }
  });

  it('requires a named dump exactly when the source is a dump', () => {
    const baseline = exampleBaseline();
    expect(
      refusal(() =>
        parseRestoreBaseline({
          ...baseline,
          source: { ...baseline.source, kind: 'dump' },
        }),
      ),
    ).toBe('RESTORE_BASELINE_INVALID');
    expect(
      refusal(() =>
        parseRestoreBaseline({
          ...baseline,
          source: { ...baseline.source, kind: 'dump', dump: ' ' },
        }),
      ),
    ).toBe('RESTORE_BASELINE_INVALID');
    expect(
      refusal(() =>
        parseRestoreBaseline({
          ...baseline,
          source: { ...baseline.source, kind: 'live', dump: 'aihub-1.dump' },
        }),
      ),
    ).toBe('RESTORE_BASELINE_INVALID');
    expect(
      parseRestoreBaseline({
        ...baseline,
        source: { ...baseline.source, kind: 'dump', dump: 'aihub-1.dump' },
      }).source,
    ).toMatchObject({ kind: 'dump', dump: 'aihub-1.dump' });
  });

  it('enforces the capture bounds but keeps an explicit truncated tail', () => {
    const baseline = exampleBaseline();
    const overBound = (limit: number) =>
      Array.from({ length: limit + 1 }, (_, index) => ({
        ...baseline.requests.rows[0],
        requestId: `req_${index}`,
      }));
    expect(
      refusal(() =>
        parseRestoreBaseline({
          ...baseline,
          requests: {
            total: RESTORE_BASELINE_LIMITS.requestInventory + 1,
            rows: overBound(RESTORE_BASELINE_LIMITS.requestInventory),
            truncated: true,
          },
        }),
      ),
    ).toBe('RESTORE_BASELINE_INVALID');
    // A total above the bound is the explicit unknown tail, not an error.
    expect(
      parseRestoreBaseline({
        ...baseline,
        requests: {
          total: RESTORE_BASELINE_LIMITS.requestInventory + 50,
          rows: baseline.requests.rows,
          truncated: true,
        },
      }).requests.truncated,
    ).toBe(true);
    expect(
      refusal(() =>
        parseRestoreBaseline({
          ...baseline,
          usage: Array.from(
            { length: RESTORE_BASELINE_LIMITS.usageGroups + 1 },
            () => baseline.usage[0],
          ),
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
