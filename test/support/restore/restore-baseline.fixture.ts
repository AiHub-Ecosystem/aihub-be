import {
  RESTORE_BASELINE_SCHEMA_VERSION,
  type RestoreBaseline,
} from '@/cli/commands/restore/restore-baseline';

/** A complete, valid baseline a spec varies one section of. */
export function exampleBaseline(
  overrides: Partial<RestoreBaseline> = {},
): RestoreBaseline {
  return {
    schemaVersion: RESTORE_BASELINE_SCHEMA_VERSION,
    source: {
      kind: 'live',
      database: 'aihub',
      databaseHost: 'db.internal:5432',
      redisDatabase: 0,
      redisHost: 'redis.internal:6379',
      capturedAt: '2026-12-20T10:00:00.000Z',
      capturedBy: 'ops-alice',
    },
    restorePoint: '2026-12-20T09:00:00.000Z',
    window: {
      from: '2026-12-20T09:00:00.000Z',
      to: '2026-12-20T10:00:00.000Z',
    },
    quota: [{ organizationId: 'org_a', month: '2026-12', count: 5 }],
    sandbox: {
      reserved: {
        total: 1,
        rows: [
          {
            requestId: 'req_1',
            organizationId: 'org_a',
            apiKeyId: null,
            monthStart: '2026-12-01',
            pool: 'customer',
            status: 'reserved',
          },
        ],
        truncated: false,
      },
      released: {
        total: 1,
        rows: [
          {
            requestId: 'req_2',
            organizationId: 'org_a',
            apiKeyId: null,
            monthStart: '2026-12-01',
            pool: 'customer',
            status: 'released',
          },
        ],
        truncated: false,
      },
      allowance: {
        defaults: [{ monthStart: '2026-12-01', allowance: 5 }],
        overrides: [
          { organizationId: 'org_a', monthStart: '2026-12-01', allowance: 2 },
        ],
        effective: [
          {
            organizationId: 'org_a',
            monthStart: '2026-12-01',
            monthlyLimit: 2,
            reserved: 1,
            sharedMonthlyLimit: 500,
            sharedReserved: 1,
          },
        ],
      },
    },
    idempotency: {
      total: 1,
      rows: [
        {
          operation: 'writing.task2.grade',
          organizationId: 'org_a',
          actorScope: '',
          keySha256: 'a'.repeat(64),
          state: 'pending',
          expiresAt: '2026-12-20T12:00:00.000Z',
        },
      ],
      truncated: false,
    },
    usage: [
      {
        organizationId: 'org_a',
        operation: 'writing.task2.grade',
        month: '2026-12',
        success: 3,
        billable: 3,
      },
    ],
    billing: {
      closures: [
        {
          organizationId: 'org_a',
          month: '2026-11',
          operation: 'writing.task2.grade',
          billableRequests: 2,
          adjustmentRequests: 0,
          totalRequests: 2,
          closedBy: 'ops-alice',
          actorSource: 'self_declared_operator',
          closedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      adjustments: [
        {
          id: 'badj_01J8QK3M7XW2P5NRTVA9BCDEFG',
          organizationId: 'org_a',
          month: '2026-11',
          operation: 'writing.task2.grade',
          requests: -1,
          reason: 'duplicate',
          corrects: { request_ids: ['req_1'] },
          actor: 'ops-alice',
          actorSource: 'self_declared_operator',
          createdAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    },
    requests: {
      total: 1,
      rows: [
        {
          requestId: 'req_1',
          organizationId: 'org_a',
          operation: 'writing.task2.grade',
          environment: 'production',
          outcome: 'success',
          billableRequests: 1,
          createdAt: '2026-12-20T09:30:00.000Z',
        },
      ],
      truncated: false,
    },
    dispatchAttempts: { total: 0, rows: [], truncated: false },
    ...overrides,
  };
}
