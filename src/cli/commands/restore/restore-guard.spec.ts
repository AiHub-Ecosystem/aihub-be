import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { exampleBaseline } from '../../../../test/support/restore/restore-baseline.fixture';
import {
  compareBillingAgainstBaseline,
  readSuppliedBaseline,
  refuseOnMissingBaselineRows,
  restoreGuardRequired,
} from './restore-guard';

const baseline = exampleBaseline();

function fixtureClosure() {
  const row = baseline.billing.closures[0];
  if (row === undefined) throw new Error('fixture has no closure');
  return row;
}

function fixtureAdjustment() {
  const row = baseline.billing.adjustments[0];
  if (row === undefined) throw new Error('fixture has no adjustment');
  return row;
}

function currentRows() {
  return {
    closures: [fixtureClosure()],
    adjustments: [fixtureAdjustment()],
  };
}

describe('compareBillingAgainstBaseline', () => {
  it('clears when every baseline row is present, with extras allowed', () => {
    const rows = currentRows();
    expect(
      compareBillingAgainstBaseline(baseline, {
        closures: [
          ...rows.closures,
          {
            organizationId: 'org_b',
            month: '2026-12',
            operation: 'x',
            billableRequests: 1,
            adjustmentRequests: 0,
            totalRequests: 1,
            closedBy: 'ops-bob',
            actorSource: 'self_declared_operator',
            closedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        adjustments: rows.adjustments,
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
        { kind: 'adjustment', id: fixtureAdjustment().id },
      ],
    });
  });

  it('blocks a closure whose total changed instead of reinserting it', () => {
    const rows = currentRows();
    expect(
      compareBillingAgainstBaseline(baseline, {
        closures: [{ ...fixtureClosure(), totalRequests: 99 }],
        adjustments: rows.adjustments,
      }).missing,
    ).toEqual([
      expect.objectContaining({
        kind: 'closure',
        reason: 'conflict',
        field: 'total_requests',
        baselineTotal: 2,
        currentTotal: 99,
      }),
    ]);
  });

  it('blocks a closure with the same total but another timestamp or actor', () => {
    const rows = currentRows();
    for (const changed of [
      { closedAt: '2026-12-02T00:00:00.000Z' },
      { closedBy: 'ops-bob' },
      { billableRequests: 9 },
      { adjustmentRequests: 9 },
      { actorSource: 'user_session' },
    ]) {
      expect(
        compareBillingAgainstBaseline(baseline, {
          closures: [{ ...fixtureClosure(), ...changed }],
          adjustments: rows.adjustments,
        }).missing,
      ).toEqual([
        expect.objectContaining({ kind: 'closure', reason: 'conflict' }),
      ]);
    }
  });

  it('blocks a reused adjustment ID that holds different values', () => {
    const rows = currentRows();
    for (const changed of [
      { requests: 5 },
      { reason: 'other reason' },
      { corrects: { request_ids: ['req_other'] } },
      { actor: 'ops-bob' },
      { actorSource: 'user_session' },
      { createdAt: '2026-12-02T00:00:00.000Z' },
      { operation: 'writing.task1.grade' },
    ]) {
      expect(
        compareBillingAgainstBaseline(baseline, {
          closures: rows.closures,
          adjustments: [{ ...fixtureAdjustment(), ...changed }],
        }).missing,
      ).toEqual([
        expect.objectContaining({
          kind: 'adjustment',
          reason: 'conflict',
          id: fixtureAdjustment().id,
        }),
      ]);
    }
  });

  it('compares only the locked Organization and month when a scope is given', () => {
    const inScope = fixtureClosure();
    // A row from another Organization/month is not this write's concern.
    expect(
      compareBillingAgainstBaseline(
        { billing: { closures: [inScope], adjustments: [] } },
        { closures: [inScope], adjustments: [] },
        { organizationId: 'org_other', month: '2026-12' },
      ),
    ).toEqual({ blocked: false, missing: [] });
    expect(
      compareBillingAgainstBaseline(
        { billing: { closures: [inScope], adjustments: [] } },
        { closures: [], adjustments: [] },
        { organizationId: inScope.organizationId, month: inScope.month },
      ).blocked,
    ).toBe(true);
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

describe('readSuppliedBaseline under a held fence', () => {
  const databaseIdentity = { database: baseline.source.database };

  function fencedFile(content: unknown): {
    readonly path: string;
    readonly env: NodeJS.ProcessEnv;
  } {
    const dir = mkdtempSync(join(tmpdir(), 'restore-guard-baseline-'));
    const path = join(dir, 'baseline.json');
    writeFileSync(path, JSON.stringify(content));
    const marker = join(dir, 'fence');
    writeFileSync(marker, 'restore_point=2026-12-20T09:00:00.000Z\n');
    return {
      path,
      env: {
        AIHUB_RESTORE_FENCE_MARKER: marker,
        DATABASE_URL: 'postgres://user:secret@db.internal:5432/aihub',
        REDIS_URL: 'redis://redis.internal:6379/0',
      },
    };
  }

  it('refuses a stale baseline for another Restore point', () => {
    // A parser-valid baseline captured before a different restore must not
    // let a guarded billing close, adjust or usage prune proceed.
    const stalePoint = '2026-12-20T08:00:00.000Z';
    const { path, env } = fencedFile(
      exampleBaseline({
        restorePoint: stalePoint,
        // The parser requires the window to begin at the Restore point, so a
        // stale baseline is one captured for its own earlier point.
        window: { from: stalePoint, to: '2026-12-20T09:00:00.000Z' },
      }),
    );
    expect(() => readSuppliedBaseline(path, env, databaseIdentity)).toThrow(
      'does not match the restore fence',
    );
  });

  it('refuses a live baseline from another database', () => {
    const captured = exampleBaseline({
      source: {
        ...exampleBaseline().source,
        database: 'aihub_sandbox',
      },
    });
    const { path, env } = fencedFile(captured);
    expect(() => readSuppliedBaseline(path, env, databaseIdentity)).toThrow(
      'captured from another database, Redis database or host',
    );
  });

  it('refuses the same database name or Redis index on another host', () => {
    const captured = exampleBaseline();
    for (const source of [
      { ...captured.source, databaseHost: 'db-other.internal:5432' },
      { ...captured.source, redisHost: 'redis-other.internal:6379' },
    ]) {
      const { path, env } = fencedFile({ ...captured, source });
      expect(() => readSuppliedBaseline(path, env, databaseIdentity)).toThrow(
        'captured from another database, Redis database or host',
      );
    }
  });

  it('matches the configured endpoint when a proxy connects to another server address', () => {
    const serverHost = '10.23.4.7:5432';
    const configuredHost = 'pooler.internal:6432';
    const captured = exampleBaseline({
      source: { ...baseline.source, databaseHost: configuredHost },
    });
    const { path, env } = fencedFile(captured);
    const poolerEnv = {
      ...env,
      DATABASE_URL: 'postgres://user:secret@pooler.internal:6432/aihub',
    };
    expect(configuredHost).not.toBe(serverHost);
    expect(
      readSuppliedBaseline(path, poolerEnv, {
        database: captured.source.database,
      }),
    ).toEqual(captured);
  });

  it('refuses missing or malformed current Redis identity', () => {
    const { path, env } = fencedFile(exampleBaseline());
    for (const redisUrl of [
      undefined,
      'not-a-url',
      'redis://redis.internal/NaN',
    ]) {
      expect(() =>
        readSuppliedBaseline(
          path,
          { ...env, REDIS_URL: redisUrl },
          databaseIdentity,
        ),
      ).toThrow('configured DATABASE_URL endpoint and readable REDIS_URL');
    }
  });

  it('refuses a live baseline without a configured database endpoint', () => {
    const { path, env } = fencedFile(exampleBaseline());
    for (const databaseUrl of [undefined, 'not-a-url', 'postgres:///aihub']) {
      expect(() =>
        readSuppliedBaseline(
          path,
          { ...env, DATABASE_URL: databaseUrl },
          databaseIdentity,
        ),
      ).toThrow('configured DATABASE_URL endpoint');
    }
  });

  it('refuses a live baseline with missing source identity', () => {
    const captured = exampleBaseline();
    for (const source of [
      { ...captured.source, databaseHost: undefined },
      { ...captured.source, redisDatabase: undefined },
      { ...captured.source, redisHost: undefined },
    ]) {
      const { path, env } = fencedFile({ ...captured, source });
      expect(() => readSuppliedBaseline(path, env, databaseIdentity)).toThrow(
        'captured from another database, Redis database or host',
      );
    }
  });

  it('accepts the matching baseline and keeps opt-in reads outside a fence', () => {
    const { path, env } = fencedFile(exampleBaseline());
    expect(
      readSuppliedBaseline(path, env, databaseIdentity)?.restorePoint,
    ).toBe('2026-12-20T09:00:00.000Z');
    // Outside a held fence an explicitly supplied baseline stays opt-in.
    const stalePoint = '2026-12-20T08:00:00.000Z';
    const stale = fencedFile(
      exampleBaseline({
        restorePoint: stalePoint,
        window: { from: stalePoint, to: '2026-12-20T09:00:00.000Z' },
      }),
    );
    expect(
      readSuppliedBaseline(stale.path, {
        AIHUB_RESTORE_FENCE_MARKER: join(tmpdir(), 'no-fence-here'),
      })?.restorePoint,
    ).toBe(stalePoint);
  });
});
