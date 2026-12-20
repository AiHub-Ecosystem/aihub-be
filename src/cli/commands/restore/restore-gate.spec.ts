import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import { evaluateRestoreGate, operationalEvidence } from './restore-gate';

const WAIVER = {
  unknown: 'restore_evidence_usage:org_a',
  actor: 'ops-alice',
  reason: 'usage window under review with #759',
  admissionPolicy: 'admission stays closed until the usage is reconciled',
  at: '2026-12-20T10:05:00.000Z',
};

describe('evaluateRestoreGate', () => {
  it('keeps an unresolved unknown open without a waiver', () => {
    expect(
      evaluateRestoreGate(exampleBaseline(), [WAIVER.unknown]),
    ).toMatchObject({ open: [WAIVER.unknown], cleared: false });
  });

  it('clears only the matching item when a waiver is supplied', () => {
    expect(
      evaluateRestoreGate(exampleBaseline(), [WAIVER.unknown], [WAIVER]),
    ).toMatchObject({ open: [], cleared: true });
    expect(
      evaluateRestoreGate(
        exampleBaseline(),
        [WAIVER.unknown, 'restore_evidence_quota:org_b'],
        [WAIVER],
      ),
    ).toMatchObject({
      open: ['restore_evidence_quota:org_b'],
      cleared: false,
    });
  });

  it('reads a persisted waiver back on a later run', () => {
    const persisted = exampleBaseline({
      operational: operationalEvidence(exampleBaseline(), {
        waivers: [WAIVER],
      }),
    });
    expect(evaluateRestoreGate(persisted, [WAIVER.unknown])).toMatchObject({
      open: [],
      cleared: true,
    });
  });

  it('does not count an incomplete waiver', () => {
    expect(
      evaluateRestoreGate(
        exampleBaseline(),
        [WAIVER.unknown],
        [{ ...WAIVER, reason: ' ' }],
      ),
    ).toMatchObject({ cleared: false });
  });
});

describe('operationalEvidence', () => {
  it('keeps earlier steps and waivers and appends the new ones', () => {
    const first = exampleBaseline({
      operational: { appliedSteps: ['quota:org_a:2026-12'] },
    });
    expect(
      operationalEvidence(first, {
        appliedSteps: ['sandbox:req_1'],
        waivers: [WAIVER],
      }),
    ).toEqual({
      appliedSteps: ['quota:org_a:2026-12', 'sandbox:req_1'],
      waivers: [WAIVER],
    });
  });
});
