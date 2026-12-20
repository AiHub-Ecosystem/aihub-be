import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import {
  compareBillingAgainstBaseline,
  refuseOnMissingBaselineRows,
  restoreGuardRequired,
} from './restore-guard';

const baseline = exampleBaseline();
const closure = baseline.billing.closures[0];
const adjustment = baseline.billing.adjustments[0];

describe('compareBillingAgainstBaseline', () => {
  it('clears when every baseline row is present, with extras allowed', () => {
    expect(
      compareBillingAgainstBaseline(baseline, {
        closures: [
          {
            organizationId: closure?.organizationId ?? '',
            month: closure?.month ?? '',
            operation: closure?.operation ?? '',
            totalRequests: closure?.totalRequests ?? 0,
          },
          {
            organizationId: 'org_b',
            month: '2026-12',
            operation: 'x',
            totalRequests: 1,
          },
        ],
        adjustments: [
          {
            id: adjustment?.id ?? '',
            organizationId: adjustment?.organizationId ?? '',
            month: adjustment?.month ?? '',
          },
        ],
      }),
    ).toEqual({ blocked: false, missing: [] });
  });

  it('blocks naming each missing closure and adjustment', () => {
    expect(
      compareBillingAgainstBaseline(baseline, {
        closures: [],
        adjustments: [],
      }),
    ).toMatchObject({
      blocked: true,
      missing: [
        { kind: 'closure', operation: 'writing.task2.grade' },
        { kind: 'adjustment', id: adjustment?.id },
      ],
    });
  });

  it('blocks a closure whose total changed instead of reinserting it', () => {
    expect(
      compareBillingAgainstBaseline(baseline, {
        closures: [
          {
            organizationId: closure?.organizationId ?? '',
            month: closure?.month ?? '',
            operation: closure?.operation ?? '',
            totalRequests: 99,
          },
        ],
        adjustments: [
          {
            id: adjustment?.id ?? '',
            organizationId: adjustment?.organizationId ?? '',
            month: adjustment?.month ?? '',
          },
        ],
      }).missing,
    ).toEqual([
      expect.objectContaining({
        kind: 'closure',
        reason: 'conflict',
        baselineTotal: 2,
        currentTotal: 99,
      }),
    ]);
  });
});

describe('refuseOnMissingBaselineRows', () => {
  it('emits a clear line and returns when nothing is missing', () => {
    const lines: string[] = [];
    refuseOnMissingBaselineRows(
      'usage:prune',
      { blocked: false, missing: [] },
      (line) => lines.push(line),
    );
    expect(lines).toEqual([
      '{"event":"restore_billing_guard","command":"usage:prune","status":"clear"}',
    ]);
  });

  it('emits one bounded line per missing row and refuses to run', () => {
    const lines: string[] = [];
    expect(() =>
      refuseOnMissingBaselineRows(
        'billing:statement',
        {
          blocked: true,
          missing: [
            {
              kind: 'closure',
              organizationId: 'org_a',
              month: '2026-11',
              operation: 'writing.task2.grade',
            },
          ],
        },
        (line) => lines.push(line),
      ),
    ).toThrow('differs from the restore baseline by missing rows');
    expect(lines).toEqual([
      expect.stringContaining('"event":"restore_billing_guard_missing"'),
    ]);
    expect(lines[0]).not.toContain('reason');
  });
});

describe('restoreGuardRequired', () => {
  it('requires the guard only while a restore fence holds', () => {
    // Outside a restore the routine close and the daily prune keep running.
    expect(restoreGuardRequired({ AIHUB_RESTORE_FENCE_MARKER: '' })).toBe(
      false,
    );
    const marker = join(mkdtempSync(join(tmpdir(), 'restore-guard-')), 'fence');
    writeFileSync(marker, 'restore_point=2026-12-20T09:00:00.000Z\n');
    expect(restoreGuardRequired({ AIHUB_RESTORE_FENCE_MARKER: marker })).toBe(
      true,
    );
  });
});
