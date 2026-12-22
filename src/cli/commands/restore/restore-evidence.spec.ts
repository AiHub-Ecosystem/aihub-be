import fileSystem, {
  existsSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import { RESTORE_BASELINE_LIMITS } from './restore-baseline';
import { parseRestoreBaselineText } from './restore-baseline-parser';
import {
  type RestoreEvidenceCliInput,
  runRestoreEvidenceCommand,
} from './restore-evidence';
import { checkRestoreEvidence } from './restore-evidence-report';
import type { RestoreEvidenceStore } from './restore-evidence-store';

function fakeStore(
  overrides: Partial<RestoreEvidenceStore> = {},
): RestoreEvidenceStore {
  return {
    redisDatabase: 3,
    redisHost: 'redis.internal:6379',
    databaseName: async () => 'aihub',
    readEvidence: async () => ({
      quota: [{ organizationId: 'org_a', month: '2026-12', count: 4 }],
      sandbox: {
        reserved: { total: 0, rows: [], truncated: false },
        released: { total: 0, rows: [], truncated: false },
        allowance: { defaults: [], overrides: [], effective: [] },
      },
      idempotency: { total: 0, rows: [], truncated: false },
      usage: [],
      billing: { closures: [], adjustments: [] },
      requests: { total: 0, rows: [], truncated: false },
      dispatchAttempts: { total: 0, rows: [], truncated: false },
    }),
    check: async () => ({
      lines: ['{"event":"restore_evidence_check_summary"}'],
    }),
    apply: async () => ({
      lines: ['{"event":"restore_evidence_apply_summary"}'],
    }),
    ...overrides,
  };
}

function directory(): string {
  return mkdtempSync(join(tmpdir(), 'restore-evidence-'));
}

let directoryFsync: jest.SpyInstance | undefined;

// The path-safety spec checks the directory fsync call; other command tests
// keep exercising file durability without depending on the temp mount.
beforeEach(() => {
  const sync = fileSystem.fsyncSync;
  directoryFsync = jest
    .spyOn(fileSystem, 'fsyncSync')
    .mockImplementation((descriptor) => {
      if (!fileSystem.fstatSync(descriptor).isDirectory()) sync(descriptor);
    });
});

afterEach(() => {
  directoryFsync?.mockRestore();
  directoryFsync = undefined;
});

function fence(path: string): NodeJS.ProcessEnv {
  return { AIHUB_RESTORE_FENCE_MARKER: path };
}

const BASE: RestoreEvidenceCliInput = {
  databaseUrl: 'postgres://user:secret@db.internal:5432/aihub',
  redisUrl: 'redis://unused/0',
  actor: 'ops-alice',
  mode: 'check',
  now: () => new Date('2026-12-20T10:00:00.000Z'),
  emit: () => undefined,
};

/** A fenced baseline on disk, and a helper to apply against it. */
async function fencedBaseline(): Promise<{
  readonly out: string;
  readonly env: NodeJS.ProcessEnv;
  readonly apply: (
    store: RestoreEvidenceStore,
    extra?: Partial<RestoreEvidenceCliInput>,
  ) => Promise<{ readonly lines: string[]; readonly error: unknown }>;
}> {
  const dir = directory();
  const out = join(dir, 'baseline.json');
  const marker = join(dir, 'fence');
  writeFileSync(marker, 'restore_point=2026-12-20T09:00:00.000Z\n');
  await runRestoreEvidenceCommand({
    ...BASE,
    mode: 'capture',
    restorePoint: '2026-12-20T09:00:00.000Z',
    out,
    env: fence(marker),
    store: fakeStore(),
  });
  return {
    out,
    env: fence(marker),
    apply: async (store, extra = {}) => {
      const lines: string[] = [];
      try {
        await runRestoreEvidenceCommand({
          ...BASE,
          mode: 'apply',
          out,
          env: fence(marker),
          emit: (line) => lines.push(line),
          store,
          ...extra,
        });
        return { lines, error: undefined };
      } catch (error) {
        return { lines, error };
      }
    },
  };
}

describe('restore:evidence', () => {
  it('requires an actor in every mode', async () => {
    await expect(
      runRestoreEvidenceCommand({ ...BASE, actor: ' ', store: fakeStore() }),
    ).rejects.toThrow('--actor is required');
  });

  it('captures a mode-0600 baseline atomically and reads it back', async () => {
    const dir = directory();
    const out = join(dir, 'baseline.json');
    const marker = join(dir, 'fence');
    writeFileSync(marker, 'restore_point=2026-12-20T09:00:00.000Z\n');
    const baseline = await runRestoreEvidenceCommand({
      ...BASE,
      mode: 'capture',
      restorePoint: '2026-12-20T09:00:00.000Z',
      out,
      env: fence(marker),
      store: fakeStore(),
    });

    // Windows ignores POSIX mode bits; the 0600 contract holds on the host.
    expect(
      process.platform === 'win32' || (statSync(out).mode & 0o777) === 0o600,
    ).toBe(true);
    expect(parseRestoreBaselineText(readFileSync(out, 'utf8'))).toEqual(
      baseline,
    );
    expect(baseline.source).toMatchObject({
      kind: 'live',
      database: 'aihub',
      redisDatabase: 3,
      capturedBy: 'ops-alice',
    });
    expect(baseline.window).toEqual({
      from: '2026-12-20T09:00:00.000Z',
      to: '2026-12-20T10:00:00.000Z',
    });
  });

  it('captures the configured endpoint when a proxy connects to another server address', async () => {
    const dir = directory();
    const out = join(dir, 'baseline.json');
    const marker = join(dir, 'fence');
    writeFileSync(marker, 'restore_point=2026-12-20T09:00:00.000Z\n');
    const serverHost = '10.23.4.7:5432';
    const baseline = await runRestoreEvidenceCommand({
      ...BASE,
      databaseUrl: 'postgres://user:secret@pooler.internal:6432/aihub',
      mode: 'capture',
      restorePoint: '2026-12-20T09:00:00.000Z',
      out,
      env: fence(marker),
      store: fakeStore(),
    });

    expect(baseline.source.databaseHost).toBe('pooler.internal:6432');
    expect(baseline.source.databaseHost).not.toBe(serverHost);
  });

  it('refuses to capture without a configured database endpoint', async () => {
    const dir = directory();
    const out = join(dir, 'baseline.json');
    const marker = join(dir, 'fence');
    writeFileSync(marker, 'restore_point=2026-12-20T09:00:00.000Z\n');
    await expect(
      runRestoreEvidenceCommand({
        ...BASE,
        databaseUrl: 'postgres:///aihub',
        mode: 'capture',
        restorePoint: '2026-12-20T09:00:00.000Z',
        out,
        env: fence(marker),
        store: fakeStore(),
      }),
    ).rejects.toThrow('DATABASE_URL needs a configured host');
    expect(existsSync(out)).toBe(false);
  });

  it('refuses check without the held fence and a matching Restore point', async () => {
    const dir = directory();
    const out = join(dir, 'baseline.json');
    const marker = join(dir, 'fence');
    writeFileSync(marker, 'restore_point=2026-12-20T09:00:00.000Z\n');
    await runRestoreEvidenceCommand({
      ...BASE,
      mode: 'capture',
      restorePoint: '2026-12-20T09:00:00.000Z',
      out,
      env: fence(marker),
      store: fakeStore(),
    });

    await expect(
      runRestoreEvidenceCommand({
        ...BASE,
        baseline: out,
        env: { AIHUB_RESTORE_FENCE_MARKER: join(dir, 'absent') },
        store: fakeStore(),
      }),
    ).rejects.toThrow('the restore fence does not hold');

    writeFileSync(marker, 'restore_point=2026-12-20T08:00:00.000Z\n');
    await expect(
      runRestoreEvidenceCommand({
        ...BASE,
        baseline: out,
        env: fence(marker),
        store: fakeStore(),
      }),
    ).rejects.toThrow('does not match the restore fence');
  });

  it('refuses to write a baseline with an over-bound section', async () => {
    const dir = directory();
    const out = join(dir, 'baseline.json');
    const marker = join(dir, 'fence');
    writeFileSync(marker, 'restore_point=2026-12-20T09:00:00.000Z\n');
    const base = fakeStore();
    const store = fakeStore({
      readEvidence: async () => ({
        ...(await base.readEvidence({
          from: '2026-12-20T09:00:00.000Z',
          to: '2026-12-20T10:00:00.000Z',
        })),
        // One row past the parser's documented bound.
        usage: Array.from(
          { length: RESTORE_BASELINE_LIMITS.usageGroups + 1 },
          () => ({
            organizationId: 'org_a',
            operation: 'writing.task2.grade',
            month: '2026-12',
            success: 1,
            billable: 1,
          }),
        ),
      }),
    });

    await expect(
      runRestoreEvidenceCommand({
        ...BASE,
        mode: 'capture',
        restorePoint: '2026-12-20T09:00:00.000Z',
        out,
        env: fence(marker),
        store,
      }),
    ).rejects.toThrow('usage holds 10001 rows, over its bound of 10000');
    // Nothing was written, so check/apply never see an unreadable file.
    expect(existsSync(out)).toBe(false);
  });

  it('checks under a matching fence and emits the report', async () => {
    const dir = directory();
    const out = join(dir, 'baseline.json');
    const marker = join(dir, 'fence');
    writeFileSync(marker, 'restore_point=2026-12-20T09:00:00.000Z\n');
    await runRestoreEvidenceCommand({
      ...BASE,
      mode: 'capture',
      sourceKind: 'live',
      restorePoint: '2026-12-20T09:00:00.000Z',
      out,
      env: fence(marker),
      store: fakeStore(),
    });
    const lines: string[] = [];

    await runRestoreEvidenceCommand({
      ...BASE,
      baseline: out,
      env: fence(marker),
      emit: (line) => lines.push(line),
      store: fakeStore(),
    });

    expect(lines).toEqual([
      '{"event":"restore_evidence_check_summary"}',
      '{"event":"restore_evidence_gate","unresolved":0,"waived":0,"open":[],"cleared":true}',
    ]);
  });

  it('refuses a live baseline from another database, host or Redis database', async () => {
    const dir = directory();
    const out = join(dir, 'baseline.json');
    const marker = join(dir, 'fence');
    writeFileSync(marker, 'restore_point=2026-12-20T09:00:00.000Z\n');
    await runRestoreEvidenceCommand({
      ...BASE,
      mode: 'capture',
      restorePoint: '2026-12-20T09:00:00.000Z',
      out,
      env: fence(marker),
      store: fakeStore(),
    });

    // Each current store or endpoint differs in exactly one identity field.
    for (const { store, databaseUrl } of [
      {
        store: fakeStore({ databaseName: async () => 'aihub_sandbox' }),
        databaseUrl: BASE.databaseUrl,
      },
      {
        store: fakeStore({ redisDatabase: 4 }),
        databaseUrl: BASE.databaseUrl,
      },
      {
        store: fakeStore({ redisHost: 'redis-other.internal:6379' }),
        databaseUrl: BASE.databaseUrl,
      },
      {
        store: fakeStore(),
        databaseUrl: 'postgres://user:secret@db-other.internal:5432/aihub',
      },
    ]) {
      await expect(
        runRestoreEvidenceCommand({
          ...BASE,
          databaseUrl,
          redisUrl: 'redis://redis.internal:6379/3',
          baseline: out,
          env: fence(marker),
          store,
        }),
      ).rejects.toThrow(
        'captured from another database, Redis database or host',
      );
    }
  });

  it('refuses apply from a dump source until the operator acknowledges it', async () => {
    const dir = directory();
    const out = join(dir, 'baseline.json');
    const marker = join(dir, 'fence');
    writeFileSync(marker, 'restore_point=2026-12-20T09:00:00.000Z\n');
    await runRestoreEvidenceCommand({
      ...BASE,
      mode: 'capture',
      sourceKind: 'dump',
      dump: 'aihub-20261220T090000Z.dump.age',
      scratchDatabase: 'aihub_restore',
      restorePoint: '2026-12-20T09:00:00.000Z',
      out,
      env: fence(marker),
      store: fakeStore({ databaseName: async () => 'aihub_restore' }),
    });

    await expect(
      runRestoreEvidenceCommand({
        ...BASE,
        mode: 'apply',
        out,
        sourceKind: 'dump',
        env: fence(marker),
        store: fakeStore(),
      }),
    ).rejects.toThrow('needs --acknowledge-dump-source true');

    // A dump baseline is checked without any live Redis connection.
    await runRestoreEvidenceCommand({
      ...BASE,
      redisUrl: '',
      baseline: out,
      sourceKind: 'dump',
      env: fence(marker),
      store: fakeStore(),
    });

    const lines: string[] = [];
    await runRestoreEvidenceCommand({
      ...BASE,
      mode: 'apply',
      out,
      sourceKind: 'dump',
      env: fence(marker),
      acknowledgeDumpSource: true,
      dumpSourceReason: 'production postgres is unreadable',
      admissionPolicy: 'keep admission closed until usage is reconciled',
      emit: (line) => lines.push(line),
      store: fakeStore(),
    });
    expect(lines).toEqual([
      expect.stringContaining('"event":"restore_evidence_weaker_source"'),
      '{"event":"restore_evidence_apply_summary"}',
      '{"event":"restore_evidence_gate","unresolved":0,"waived":0,"open":[],"cleared":true}',
    ]);
  });

  it('keeps the gate uncleared while an unknown is neither reconciled nor waived', async () => {
    const dir = directory();
    const out = join(dir, 'baseline.json');
    const marker = join(dir, 'fence');
    writeFileSync(marker, 'restore_point=2026-12-20T09:00:00.000Z\n');
    const store = fakeStore({
      apply: async () => ({
        lines: [
          JSON.stringify({
            event: 'restore_evidence_usage',
            organization_id: 'org_a',
            status: 'unknown',
          }),
        ],
      }),
    });
    await runRestoreEvidenceCommand({
      ...BASE,
      mode: 'capture',
      restorePoint: '2026-12-20T09:00:00.000Z',
      out,
      env: fence(marker),
      store: fakeStore(),
    });

    const lines: string[] = [];
    await expect(
      runRestoreEvidenceCommand({
        ...BASE,
        mode: 'apply',
        out,
        env: fence(marker),
        emit: (line) => lines.push(line),
        store,
      }),
    ).rejects.toThrow('unresolved restore evidence remains');
    expect(lines.at(-1)).toContain('"cleared":false');
    expect(lines.at(-1)).toContain('"open":["restore_evidence_usage:org_a"]');

    lines.length = 0;
    await runRestoreEvidenceCommand({
      ...BASE,
      mode: 'apply',
      out,
      env: fence(marker),
      emit: (line) => lines.push(line),
      waiver: 'restore_evidence_usage:org_a',
      waiverReason: 'usage window under review with #759',
      admissionPolicy: 'admission stays closed until the usage is reconciled',
      // The first run recorded its open unknown in the file; a waiver run
      // reads that record again, as a real retry would.
      store: fakeStore({
        apply: async () => ({ lines: [] }),
      }),
    });
    expect(lines.at(-1)).toContain('"cleared":true');
  });

  it('labels an unknown with every identity dimension, so one waiver clears one item', async () => {
    const { apply } = await fencedBaseline();
    const store = fakeStore({
      apply: async () => ({
        lines: [
          // The same Organization and month, but two different adjustments:
          // a label of kind+org only would let one waiver clear both.
          JSON.stringify({
            event: 'restore_evidence_billing',
            kind: 'adjustment',
            organization_id: 'org_a',
            month: '2026-11',
            id: 'badj_01J8QK3M7XW2P5NRTVA9BCDEFG',
            status: 'unknown',
          }),
          JSON.stringify({
            event: 'restore_evidence_billing',
            kind: 'adjustment',
            organization_id: 'org_a',
            month: '2026-11',
            id: 'badj_01J8QK3M7XW2P5NRTVA9BCDEFH',
            status: 'unknown',
          }),
        ],
      }),
    });
    const { lines, error } = await apply(store, {
      waiver: 'adjustment:org_a:2026-11:badj_01J8QK3M7XW2P5NRTVA9BCDEFG',
      waiverReason: 'the first adjustment is reconciled',
      admissionPolicy: 'admission stays closed for the second',
    });
    expect(error).toBeInstanceOf(Error);
    expect(lines.at(-1)).toContain('"cleared":false');
    expect(lines.at(-1)).toContain(
      '"open":["adjustment:org_a:2026-11:badj_01J8QK3M7XW2P5NRTVA9BCDEFH"]',
    );
    expect(lines.at(-1)).toContain('"waived":1');
  });

  it('keeps Sandbox allowance waivers distinct by month_start', async () => {
    const { apply } = await fencedBaseline();
    const lines = [
      JSON.stringify({
        event: 'restore_evidence_sandbox',
        kind: 'missing_allowance_default',
        month_start: '2026-11-01',
        unknown: true,
      }),
      JSON.stringify({
        event: 'restore_evidence_sandbox',
        kind: 'missing_allowance_default',
        month_start: '2026-12-01',
        unknown: true,
      }),
      JSON.stringify({
        event: 'restore_evidence_sandbox',
        kind: 'missing_allowance_override',
        organization_id: 'org_a',
        month_start: '2026-11-01',
        unknown: true,
      }),
      JSON.stringify({
        event: 'restore_evidence_sandbox',
        kind: 'missing_allowance_override',
        organization_id: 'org_a',
        month_start: '2026-12-01',
        unknown: true,
      }),
    ];

    const { lines: emitted, error } = await apply(
      fakeStore({ apply: async () => ({ lines }) }),
      {
        waiver:
          'missing_allowance_default:2026-11-01,missing_allowance_override:org_a:2026-11-01',
        waiverReason: 'November allowance rows were reconciled',
        admissionPolicy: 'keep the gate open for unreconciled December rows',
      },
    );

    expect(error).toBeInstanceOf(Error);
    const gate = emitted.at(-1) ?? '';
    expect(gate).toContain('"cleared":false');
    expect(gate).toContain(
      '"open":["missing_allowance_default:2026-12-01","missing_allowance_override:org_a:2026-12-01"]',
    );
    expect(gate).toContain('"waived":2');
  });

  it('keeps the gate open for a missing quota counter and a lost reservation', async () => {
    const { apply } = await fencedBaseline();
    // Real report output, not a hand-written line, so the marker the gate
    // reads is exactly the one checkRestoreEvidence emits.
    const store = fakeStore({
      apply: async () => ({
        lines: checkRestoreEvidence(
          exampleBaseline(),
          {
            quota: new Map([['org_a:2026-12', null]]),
            sandbox: {
              reservations: new Map(),
              defaults: new Map<string, number>(),
              overrides: new Map<string, number>(),
            },
            idempotency: new Map(),
            usage: [],
            requests: new Set<string>(),
            dispatchAttempts: new Set<string>(),
          },
          new Date('2026-12-20T10:00:00.000Z'),
        ).lines,
      }),
    });

    const { lines, error } = await apply(store);

    expect(error).toBeInstanceOf(Error);
    const gate = lines.at(-1) ?? '';
    expect(gate).toContain('"cleared":false');
    expect(gate).toContain('restore_evidence_quota:org_a');
    expect(gate).toContain('missing_reservation:org_a:2026-12-01:req_1');
  });

  it('clears the gate once the actionable unknowns are waived, even with a summary', async () => {
    const { apply } = await fencedBaseline();
    const lines = [
      JSON.stringify({
        event: 'restore_evidence_quota',
        organization_id: 'org_a',
        month: '2026-12',
        outcome: 'missing',
        status: 'unknown',
      }),
      // The summary is still unknown: it aggregates the line above and is not
      // itself an item an operator can reconcile or waive.
      JSON.stringify({
        event: 'restore_evidence_check_summary',
        unknown: 1,
        status: 'unknown',
      }),
    ];

    const unwaived = await apply(fakeStore({ apply: async () => ({ lines }) }));
    expect(unwaived.lines.at(-1)).toContain('"cleared":false');

    const waived = await apply(fakeStore({ apply: async () => ({ lines }) }), {
      waiver: 'restore_evidence_quota:org_a:2026-12',
      waiverReason: 'the counter is reconciled from surviving Redis',
      admissionPolicy: 'admission stays closed until the counter is set',
    });
    expect(waived.error).toBeUndefined();
    expect(waived.lines.at(-1)).toContain('"cleared":true');
  });

  it('keeps two idempotency rows of one scope distinct, so one waiver clears one', async () => {
    const { apply } = await fencedBaseline();
    const row = (keySha256: string) =>
      JSON.stringify({
        event: 'restore_evidence_idempotency',
        operation: 'writing.task2.grade',
        organization_id: 'org_a',
        actor_scope: '',
        key_sha256: keySha256,
        baseline_state: 'pending',
        current_state: 'completed',
        outcome: 'completed_after_snapshot',
        status: 'unknown',
      });
    const first = `restore_evidence_idempotency:org_a:writing.task2.grade::${'a'.repeat(64)}`;
    const second = `restore_evidence_idempotency:org_a:writing.task2.grade::${'b'.repeat(64)}`;
    const lines = [row('a'.repeat(64)), row('b'.repeat(64))];

    const { lines: emitted, error } = await apply(
      fakeStore({ apply: async () => ({ lines }) }),
      {
        waiver: first,
        waiverReason: 'the first request is reconciled',
        admissionPolicy: 'admission stays closed for the second',
      },
    );

    expect(error).toBeInstanceOf(Error);
    const gate = emitted.at(-1) ?? '';
    expect(gate).toContain('"cleared":false');
    // Exactly the unwaived row stays open: the waiver cleared only its own.
    expect(gate).toContain(`"open":[${JSON.stringify(second)}]`);
    expect(gate).not.toContain(JSON.stringify(first));
  });

  it('keeps the gate open for an unexpired pending idempotency row without touching it', async () => {
    const { apply } = await fencedBaseline();
    const record = exampleBaseline().idempotency.rows[0];
    if (record === undefined) throw new Error('fixture has no idempotency row');
    const lines = [
      JSON.stringify({
        event: 'restore_evidence_idempotency',
        operation: record.operation,
        organization_id: record.organizationId,
        actor_scope: record.actorScope,
        key_sha256: record.keySha256,
        baseline_state: 'pending',
        current_state: 'pending',
        outcome: 'unexpired_pending',
        at_most_once_held: false,
        status: 'unknown',
      }),
    ];

    const { lines: emitted, error } = await apply(
      fakeStore({ apply: async () => ({ lines }) }),
    );

    expect(error).toBeInstanceOf(Error);
    expect(emitted.at(-1)).toContain('"cleared":false');
    // The row is reported, never rewritten: no apply step for it.
    expect(emitted.join('\n')).not.toContain('"kind":"idempotency_failed"');
  });
});
