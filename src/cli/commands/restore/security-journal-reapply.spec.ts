import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type {
  PostgresRawParameter,
  PostgresRawRow,
  PrismaClient,
  PrismaTransactionClient,
} from '@/modules/persistence/persistence.module';
import {
  type QueryFake,
  prismaFromQueryFake,
} from '@/modules/persistence/testing/query-fake-client';
import { COMMAND_OPTIONS } from '../../../../scripts/cli/operator-safety.cjs';
import { runSecurityJournalReapplyCommand } from './security-journal-reapply';
import { replaySecurityJournalAct } from './security-journal-reapply-acts';
import {
  type HeldProbeClient,
  findHeldSecurityJournalEntries,
} from './security-journal-reapply-markers';
import { netSecurityJournalEntries } from './security-journal-reapply-netting';
import {
  isWithdrawnLift,
  withdrawnCommand,
} from './security-journal-reapply-review';
import type {
  SecurityJournalPayloadRecord,
  SecurityJournalPlanItem,
} from './security-journal-reapply-types';

type ReapplyClient = NonNullable<
  Parameters<typeof runSecurityJournalReapplyCommand>[0]['client']
>;
type ModelArguments = Readonly<Record<string, PostgresRawParameter>>;
type ModelResult = PostgresRawRow | number | null;

function heldProbeClient(
  execute: (
    sql: string,
    values: readonly PostgresRawParameter[],
  ) => Promise<number>,
  opened?: (count: number) => void,
): HeldProbeClient {
  let transactions = 0;
  const fake: QueryFake = {
    query: async () => [],
    execute,
    transaction: async (operation) => {
      opened?.(++transactions);
      return operation({ query: async () => [], execute });
    },
  };
  return prismaFromQueryFake(fake);
}

function runnerClient(
  execute: (sql: string, ...values: PostgresRawParameter[]) => Promise<number>,
  query: (
    sql: string,
    ...values: PostgresRawParameter[]
  ) => Promise<readonly PostgresRawRow[]> = async () => [],
  models: {
    readonly apiKey?: {
      readonly findUnique?: (args: ModelArguments) => Promise<ModelResult>;
      readonly findFirst?: (args: ModelArguments) => Promise<ModelResult>;
      readonly updateMany?: (args: ModelArguments) => Promise<ModelResult>;
    };
    readonly writingEmbedConfig?: {
      readonly findFirst?: (args: ModelArguments) => Promise<ModelResult>;
    };
  } = {},
): ReapplyClient {
  const fake: QueryFake = {
    query: async (sql, values) => await query(sql, ...values),
    execute: async (sql, values) => await execute(sql, ...values),
    transaction: async (operation) =>
      await operation({
        query: async (sql, values) => await query(sql, ...values),
        execute: async (sql, values) => await execute(sql, ...values),
      }),
  };
  const attachOrm = (
    raw: PrismaClient | PrismaTransactionClient,
  ): PrismaClient => {
    const model = (
      name: string,
      state: {
        readonly where?: PostgresRawParameter;
        readonly select?: readonly string[];
      } = {},
    ) =>
      new Proxy(
        {},
        {
          get: (_target, property) => {
            if (typeof property !== 'string' || property === 'then')
              return undefined;
            if (property === 'where')
              return (where: PostgresRawParameter) =>
                model(name, { ...state, where });
            if (property === 'select')
              return (...select: string[]) => model(name, { ...state, select });

            const args: Record<string, PostgresRawParameter> = {};
            if (state.where !== undefined) args['where'] = state.where;
            if (state.select !== undefined) {
              args['select'] = Object.fromEntries(
                state.select.map((field) => [field, true]),
              );
            }
            if (property === 'first') {
              return async () => {
                if (name === 'UserAccount') {
                  const where = state.where;
                  if (
                    typeof where === 'object' &&
                    where !== null &&
                    'username' in where
                  ) {
                    return { id: 'usr_operator', status: 'active' };
                  }
                  if (state.select?.includes('status') === true) {
                    return {
                      id:
                        isRecord(where) && typeof where['id'] === 'string'
                          ? where['id']
                          : undefined,
                      status: 'closed',
                    };
                  }
                  return {
                    id:
                      isRecord(where) && typeof where['id'] === 'string'
                        ? where['id']
                        : undefined,
                  };
                }
                if (name === 'Organization')
                  return { id: 'org_local-development', status: 'active' };
                if (name === 'ApiKey') {
                  if (models.apiKey?.findUnique !== undefined)
                    return await models.apiKey.findUnique(args);
                  if (models.apiKey?.findFirst !== undefined)
                    return await models.apiKey.findFirst(args);
                  return null;
                }
                if (name === 'WritingEmbedConfig')
                  return await (models.writingEmbedConfig?.findFirst?.(args) ??
                    null);
                return null;
              };
            }
            if (property === 'all') return async () => [];
            if (property === 'aggregate') return async () => ({ count: 0 });
            if (property === 'updateAndCount') {
              return async (data: PostgresRawParameter) => {
                const result = await models.apiKey?.updateMany?.({
                  ...args,
                  data,
                });
                return typeof result === 'object' &&
                  result !== null &&
                  'count' in result
                  ? result['count']
                  : typeof result === 'number'
                    ? result
                    : 1;
              };
            }
            if (property === 'createAndCount') return async () => 1;
            if (property === 'create')
              return async (data: PostgresRawParameter) => data;
            if (property === 'updateFirst') return async () => 1;
            if (property === 'deleteAndCount') return async () => 1;
            return undefined;
          },
        },
      );
    const orm = {
      public: new Proxy(
        {},
        {
          get: (_target, name) =>
            typeof name === 'string' ? model(name) : undefined,
        },
      ),
    };
    const transaction =
      'transaction' in raw && typeof raw.transaction === 'function'
        ? raw.transaction.bind(raw)
        : undefined;
    const wrapped = Object.assign(raw, { orm });
    if (typeof transaction === 'function') {
      Object.assign(wrapped, {
        transaction: <T>(
          operation: (tx: PrismaClient) => Promise<T>,
          options?: Parameters<PrismaClient['transaction']>[1],
        ) =>
          transaction(
            (tx: PrismaTransactionClient) => operation(attachOrm(tx)),
            options,
          ),
      });
    }
    return wrapped as PrismaClient;
  };

  const client = attachOrm(prismaFromQueryFake(fake));
  return Object.assign(client, {
    close: async () => undefined,
  });
}

function applyItem(
  record: SecurityJournalPayloadRecord,
): SecurityJournalPlanItem {
  return { record, outcome: 'apply', reason: 'unit' };
}

async function withFence(
  payload: string,
  apply: boolean,
  client: ReapplyClient,
  verify: (
    command: ReturnType<typeof runSecurityJournalReapplyCommand>,
    lines: string[],
  ) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'security-journal-reapply-'));
  const markerPath = join(directory, 'fence');
  writeFileSync(
    markerPath,
    'restore_point=2026-12-20T09:00:00.000Z\nfence_time=2026-12-20T09:10:00.000Z\n',
  );
  const lines: string[] = [];
  try {
    await verify(
      runSecurityJournalReapplyCommand({
        databaseUrl: '',
        database: 'aihub',
        actor: 'operator',
        since: '2026-12-20T09:00:00.000Z',
        apply,
        allowEmpty: false,
        payload,
        env: { AIHUB_RESTORE_FENCE_MARKER: markerPath },
        emit: (line) => lines.push(line),
        client,
      }),
      lines,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function runWithHeldEntry(
  records: readonly Record<string, unknown>[],
  heldId: string,
): Promise<string[]> {
  const lines: string[] = [];
  const client = runnerClient(async (_sql, id) => (id === heldId ? 0 : 1));
  await withFence(
    records.map((entry) => JSON.stringify(entry)).join('\n'),
    true,
    client,
    async (command, output) => {
      await expect(command).resolves.toMatchObject({ unresolved: 0 });
      lines.push(...output);
    },
  );
  return lines;
}

function expectHeldEntryWasNetted(lines: readonly string[]): void {
  expect(lines.some((line) => line.includes('"cancelled":1'))).toBe(true);
  expect(lines.some((line) => line.includes('"held":1'))).toBe(true);
  expect(lines.some((line) => line.includes('"reason":"act_failed"'))).toBe(
    false,
  );
}

describe('security journal held-entry probe', () => {
  it('prints only declared, target-scoped operator commands for every Lift', () => {
    const records: SecurityJournalPayloadRecord[] = [
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000001',
        recordedAt: '2026-12-20T09:00:00.000001Z',
        entry: {
          act: 'organization.restored',
          organizationId: 'org_acme',
          state: {},
        },
      },
      {
        database: 'aihub_sandbox',
        id: 'sj_01J00000000000000000000002',
        recordedAt: '2026-12-20T09:00:00.000002Z',
        entry: {
          act: 'user.restored',
          userAccountId: 'usr_01J00000000000000000000000',
          state: {},
        },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000003',
        recordedAt: '2026-12-20T09:00:00.000003Z',
        entry: {
          act: 'user.verification_reopened',
          userAccountId: 'usr_01J00000000000000000000000',
          state: {},
        },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000004',
        recordedAt: '2026-12-20T09:00:00.000004Z',
        entry: {
          act: 'writing_embed_origin.added',
          organizationId: 'org_acme',
          state: {
            embedId: 'emb_01J00000000000000000000000',
            environment: 'production',
            origin: 'https://my_app.example.com',
          },
        },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000005',
        recordedAt: '2026-12-20T09:00:00.000005Z',
        entry: {
          act: 'customer_end_user.erasure_abandoned',
          organizationId: 'org_acme',
          state: {
            endUserId: 'customer-id',
            operationId: 'operation-123',
          },
        },
      },
      ...['https://a.example$(cmd)', "https://a'b.example"].map(
        (origin, index): SecurityJournalPayloadRecord => ({
          database: 'aihub',
          id: `sj_01J0000000000000000000000${6 + index}`,
          recordedAt: `2026-12-20T09:00:00.00000${6 + index}Z`,
          entry: {
            act: 'writing_embed_origin.added',
            organizationId: 'org_acme',
            state: {
              embedId: 'emb_01J00000000000000000000000',
              environment: 'production',
              origin,
            },
          },
        }),
      ),
    ];
    const commands = records.flatMap((record) => {
      const command = withdrawnCommand(record);
      return command === undefined ? [] : [command];
    });
    expect(commands).toHaveLength(records.length);
    for (const command of commands) {
      const [name, ...args] = command.split(' ');
      expect(name).toBeDefined();
      const allowed = COMMAND_OPTIONS[name!];
      expect(allowed).toBeDefined();
      const options = args
        .filter(
          (token) =>
            token.startsWith('--') &&
            !['--target', '--dry-run'].includes(token),
        )
        .map((token) => token.slice(2));
      expect(
        allowed !== undefined &&
          options.every((option) => allowed.includes(option)),
      ).toBe(true);
      expect(args).toContain('--target');
    }
    expect(commands[4]).not.toContain('operation-123');
    expect(commands[4]).not.toContain('customer-id');
    expect(commands[3]).toContain("--origin 'https://my_app.example.com'");
    for (const command of commands.slice(-2)) {
      expect(command).toContain('--origin <origin>');
      expect(command).not.toContain('$(cmd)');
      expect(command).not.toContain('quoted');
    }
  });

  it('maps an active API key revocation to an applied outcome', async () => {
    let updates = 0;
    const client = runnerClient(
      async () => 1,
      async (sql) =>
        sql.includes('FROM api_keys')
          ? [
              {
                organization_id: 'org_local-development',
                hash_hex: 'a'.repeat(64),
                name: 'Leaked key',
                key_prefix: 'aik_live',
                status: 'active',
              },
            ]
          : [],
      {
        apiKey: {
          updateMany: async () => {
            updates += 1;
            return { count: 1 };
          },
        },
      },
    );
    const record: SecurityJournalPayloadRecord = {
      database: 'aihub',
      id: 'sj_01J00000000000000000000001',
      recordedAt: '2026-12-20T09:00:00.123456Z',
      entry: {
        act: 'api_key.revoked',
        organizationId: 'org_local-development',
        state: { apiKeyId: 'ak_01J00000000000000000000000' },
      },
    };

    await expect(
      replaySecurityJournalAct(client, applyItem(record), 'usr_operator', true),
    ).resolves.toEqual({ outcome: 'applied' });
    expect(updates).toBe(1);
  });

  it('maps a missing rotated-key replacement to the Organization contact list', async () => {
    const client = runnerClient(
      async () => 1,
      async (sql) =>
        sql.includes('FROM api_keys')
          ? [
              {
                organization_id: 'org_local-development',
                hash_hex: 'a'.repeat(64),
                name: 'Rotated key',
                key_prefix: 'aik_live',
                status: 'revoked',
              },
            ]
          : [],
    );
    const record: SecurityJournalPayloadRecord = {
      database: 'aihub',
      id: 'sj_01J00000000000000000000002',
      recordedAt: '2026-12-20T09:00:00.123456Z',
      entry: {
        act: 'api_key.rotated',
        organizationId: 'org_local-development',
        state: {
          apiKeyId: 'ak_01J00000000000000000000000',
          replacementId: 'ak_01J00000000000000000000001',
        },
      },
    };

    await expect(
      replaySecurityJournalAct(client, applyItem(record), 'usr_operator', true),
    ).resolves.toEqual({
      outcome: 'already_satisfied',
      contactOrganizationIds: ['org_local-development'],
    });
  });

  it('prints the Organization contact entry for a missing rotated-key replacement', async () => {
    const client = runnerClient(
      async () => 1,
      async (sql) =>
        sql.includes('FROM api_keys')
          ? [
              {
                organization_id: 'org_local-development',
                hash_hex: 'a'.repeat(64),
                name: 'Rotated key',
                key_prefix: 'aik_live',
                status: 'active',
              },
            ]
          : [],
    );
    const payload = JSON.stringify({
      database: 'aihub',
      id: 'sj_01J00000000000000000000004',
      act: 'api_key.rotated',
      organization_id: 'org_local-development',
      user_account_id: null,
      recorded_at: '2026-12-20T09:00:00.123456Z',
      state: {
        apiKeyId: 'ak_01J00000000000000000000000',
        replacementId: 'ak_01J00000000000000000000001',
      },
    });

    await withFence(payload, true, client, async (command, lines) => {
      await expect(command).resolves.toMatchObject({ unresolved: 0 });
      expect(
        lines.some((line) =>
          line.includes('"organizations":["org_local-development"]'),
        ),
      ).toBe(true);
    });
  });

  it('maps a Writing embed origin removal to an applied outcome', async () => {
    const client = runnerClient(
      async () => 1,
      async () => [{ id: 'org_local-development', status: 'active' }],
      {
        writingEmbedConfig: {
          findFirst: async () => ({
            embedId: 'emb_01J00000000000000000000000',
            organizationId: 'org_local-development',
            environment: 'production',
            origins: ['https://app.example.test'],
          }),
        },
      },
    );
    const record: SecurityJournalPayloadRecord = {
      database: 'aihub',
      id: 'sj_01J00000000000000000000003',
      recordedAt: '2026-12-20T09:00:00.123456Z',
      entry: {
        act: 'writing_embed_origin.removed',
        organizationId: 'org_local-development',
        state: {
          embedId: 'emb_01J00000000000000000000000',
          environment: 'production',
          origin: 'https://app.example.test',
        },
      },
    };

    await expect(
      replaySecurityJournalAct(client, applyItem(record), 'usr_operator', true),
    ).resolves.toEqual({ outcome: 'applied' });
  });

  it('returns ids already held by the restored database', async () => {
    const heldId = 'sj_01J00000000000000000000001';
    const newId = 'sj_01J00000000000000000000002';
    const records: readonly SecurityJournalPayloadRecord[] = [
      heldId,
      newId,
    ].map((id) => ({
      database: 'aihub',
      id,
      recordedAt: '2026-12-20T09:00:00.000001Z',
      entry: {
        act: 'organization.suspended',
        organizationId: 'org_local-development',
        state: {},
      },
    }));
    const fake = heldProbeClient(async (_sql, values) =>
      values[0] === heldId ? 0 : 1,
    );

    const held = await findHeldSecurityJournalEntries(fake, records);
    expect([...held]).toEqual([heldId]);
  });

  it('probes held entries in transactions capped at one hundred inserts', async () => {
    let transactions = 0;
    const fake = heldProbeClient(
      async () => 1,
      () => {
        transactions += 1;
      },
    );
    const records: SecurityJournalPayloadRecord[] = Array.from(
      { length: 101 },
      (_, index) => ({
        database: 'aihub',
        id: `sj_01J000000000000000000000${String(index).padStart(2, '0')}`,
        recordedAt: '2026-12-20T09:00:00.000001Z',
        entry: {
          act: 'organization.suspended',
          organizationId: 'org_local-development',
          state: {},
        },
      }),
    );

    await expect(
      findHeldSecurityJournalEntries(fake, records),
    ).resolves.toEqual(new Set());
    expect(transactions).toBe(2);
  });

  it('does not swallow a database error that happens to share preview wording', async () => {
    const record: SecurityJournalPayloadRecord = {
      database: 'aihub',
      id: 'sj_01J00000000000000000000001',
      recordedAt: '2026-12-20T09:00:00.000001Z',
      entry: {
        act: 'organization.suspended',
        organizationId: 'org_local-development',
        state: {},
      },
    };
    const fake: HeldProbeClient = {
      transaction: async () => {
        throw internalError('security-journal-preview-rollback');
      },
    };
    await expect(
      findHeldSecurityJournalEntries(fake, [record]),
    ).rejects.toThrow('security-journal-preview-rollback');
  });

  it('reports a failed act safely and continues with the next entry', async () => {
    let calls = 0;
    const client = runnerClient(
      async () => {
        calls += 1;
        if (calls === 4) throw new Error('private database message');
        return 1;
      },
      async (query) =>
        query.includes('set_config')
          ? []
          : [{ name: 'Local', status: 'active' }],
    );
    const payload = [1, 2]
      .map((suffix) =>
        JSON.stringify({
          database: 'aihub',
          id: `sj_01J0000000000000000000000${suffix}`,
          act: 'organization.suspended',
          organization_id: 'org_local-development',
          user_account_id: null,
          recorded_at: `2026-12-20T09:01:00.00000${suffix}Z`,
          state: {},
        }),
      )
      .join('\n');
    await withFence(payload, true, client, async (command, lines) => {
      await expect(command).rejects.toThrow('1 unresolved');
      expect(
        lines.some((line) => line.includes('private database message')),
      ).toBe(false);
      expect(
        lines.filter((line) => line.includes('"outcome":"applied"')),
      ).toHaveLength(1);
      expect(lines.some((line) => line.includes('"reason":"act_failed"'))).toBe(
        true,
      );
    });
  });

  it('does not stop after one marker insert fails', async () => {
    const firstId = 'sj_01J00000000000000000000011';
    let firstMarkerCalls = 0;
    const client = runnerClient(
      async (_sql, id) => {
        if (id === firstId) {
          firstMarkerCalls += 1;
          if (firstMarkerCalls === 2) throw new Error('private marker error');
        }
        return 1;
      },
      async (sql) =>
        sql.includes('set_config') ? [] : [{ name: 'Local', status: 'active' }],
    );
    const payload = [firstId, 'sj_01J00000000000000000000012']
      .map((id, index) =>
        JSON.stringify({
          database: 'aihub',
          id,
          act: 'organization.suspended',
          organization_id: 'org_local-development',
          user_account_id: null,
          recorded_at: `2026-12-20T09:01:00.00000${index + 1}Z`,
          state: {},
        }),
      )
      .join('\n');
    await withFence(payload, true, client, async (command, lines) => {
      await expect(command).rejects.toThrow('1 unresolved');
      expect(lines.some((line) => line.includes('private marker error'))).toBe(
        false,
      );
      expect(lines.some((line) => line.includes('"reason":"act_failed"'))).toBe(
        true,
      );
      expect(lines.some((line) => line.includes('"outcome":"applied"'))).toBe(
        true,
      );
    });
  });

  it('reports a marker_failed cancelled entry and continues without exposing the database error', async () => {
    const cancelledId = 'sj_01J00000000000000000000031';
    let cancelledMarkerCalls = 0;
    const client = runnerClient(
      async (_sql, id) => {
        if (id === cancelledId) {
          cancelledMarkerCalls += 1;
          if (cancelledMarkerCalls === 2)
            throw new Error('private cancelled marker error');
        }
        return 1;
      },
      async (sql) =>
        sql.includes('set_config') ? [] : [{ name: 'Local', status: 'active' }],
    );
    const payload = [
      {
        id: cancelledId,
        act: 'organization.suspended',
        recorded_at: '2026-12-20T09:01:00.000001Z',
      },
      {
        id: 'sj_01J00000000000000000000032',
        act: 'organization.restored',
        recorded_at: '2026-12-20T09:01:00.000002Z',
      },
    ]
      .map(({ id, act, recorded_at }) =>
        JSON.stringify({
          database: 'aihub',
          id,
          act,
          organization_id: 'org_local-development',
          user_account_id: null,
          recorded_at,
          state: {},
        }),
      )
      .join('\n');
    await withFence(payload, true, client, async (command, lines) => {
      await expect(command).rejects.toThrow('1 unresolved');
      const entryResult = lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find(
          (line) =>
            line['entry_id'] === cancelledId && line['outcome'] !== undefined,
        );
      expect(entryResult).toMatchObject({
        outcome: 'unresolved',
        reason: 'marker_failed',
      });
      expect(
        lines.some((line) => line.includes('private cancelled marker error')),
      ).toBe(false);
      expect(
        lines.some(
          (line) =>
            line.includes('sj_01J00000000000000000000032') &&
            line.includes('"outcome":"nothing_to_do"'),
        ),
      ).toBe(true);
    });
  });

  it('detects held ids in apply mode before planning their acts', async () => {
    const client = runnerClient(async () => 0);
    const payload = JSON.stringify({
      database: 'aihub',
      id: 'sj_01J00000000000000000000001',
      act: 'organization.suspended',
      organization_id: 'org_local-development',
      user_account_id: null,
      recorded_at: '2026-12-20T09:01:00.000001Z',
      state: {},
    });
    await withFence(payload, true, client, async (command, lines) => {
      await expect(command).resolves.toMatchObject({ unresolved: 0 });
      expect(lines.at(-1)).toContain('"held":1');
      expect(lines.some((line) => line.includes('"unresolved":1'))).toBe(false);
    });
  });

  it('settles an older identity change when a later same-Organization entry is held', async () => {
    const oldId = 'sj_01J00000000000000000000061';
    const heldId = 'sj_01J00000000000000000000062';
    const calls = new Map<string, number>();
    const client = runnerClient(async (_sql, id) => {
      if (typeof id !== 'string') throw new Error('expected a journal id');
      const count = (calls.get(id) ?? 0) + 1;
      calls.set(id, count);
      return id === heldId ? 0 : 1;
    });
    const state = {
      issuer: 'https://issuer.example',
      jwksUrl: null,
      publicKeysJwks: null,
      allowedAlgorithms: ['RS256'],
      maxAssertionTtlSeconds: 300,
      status: 'active',
      revision: '1',
      jwksCacheVersion: '1',
    };
    const payload = [oldId, heldId]
      .map((id, index) =>
        JSON.stringify({
          database: 'aihub',
          id,
          act: 'organization.identity_config_set',
          organization_id: 'org_local-development',
          user_account_id: null,
          recorded_at: `2026-12-20T09:01:00.00000${index + 1}Z`,
          state,
        }),
      )
      .join('\n');
    await withFence(payload, true, client, async (command, lines) => {
      await expect(command).resolves.toMatchObject({ unresolved: 0 });
      expect(
        lines.some((line) => line.includes('superseded_by_held_identity')),
      ).toBe(true);
      expect(calls.get(oldId)).toBe(2);
      expect(lines.some((line) => line.includes('"outcome":"held"'))).toBe(
        true,
      );
      expect(JSON.parse(lines.at(-1) ?? 'null')).toEqual({
        event: 'security_journal_reapply',
        mode: 'apply',
        held: 1,
        cancelled: 1,
        nothing_to_do: 0,
        applied: 0,
        would_apply: 0,
        already_satisfied: 0,
        absent: 0,
        unresolved: 0,
        withdrawn: 0,
      });
    });
  });

  it('nets a membership restriction against a later held Lift before replay', async () => {
    const heldId = 'sj_01J00000000000000000000022';
    const lines = await runWithHeldEntry(
      [
        {
          database: 'aihub',
          id: 'sj_01J00000000000000000000021',
          act: 'membership.role_demoted',
          organization_id: 'org_local-development',
          user_account_id: 'usr_01J00000000000000000000001',
          recorded_at: '2026-12-20T09:00:00.000001Z',
          state: { fromRole: 'admin', toRole: 'member' },
        },
        {
          database: 'aihub',
          id: heldId,
          act: 'membership.role_promoted',
          organization_id: 'org_local-development',
          user_account_id: 'usr_01J00000000000000000000001',
          recorded_at: '2026-12-20T09:00:00.000002Z',
          state: { fromRole: 'member', toRole: 'admin' },
        },
      ],
      heldId,
    );
    expect(lines.length).toBeGreaterThan(0);
    expectHeldEntryWasNetted(lines);
  });

  it('nets a suspension against a later held restore before replay', async () => {
    const heldId = 'sj_01J00000000000000000000032';
    const lines = await runWithHeldEntry(
      [
        {
          database: 'aihub',
          id: 'sj_01J00000000000000000000031',
          act: 'organization.suspended',
          organization_id: 'org_local-development',
          user_account_id: null,
          recorded_at: '2026-12-20T09:00:00.000001Z',
          state: {},
        },
        {
          database: 'aihub',
          id: heldId,
          act: 'organization.restored',
          organization_id: 'org_local-development',
          user_account_id: null,
          recorded_at: '2026-12-20T09:00:00.000002Z',
          state: {},
        },
      ],
      heldId,
    );
    expect(lines.length).toBeGreaterThan(0);
    expectHeldEntryWasNetted(lines);
  });

  it('lists an unheld restore when its earlier suspension is already held', async () => {
    const heldId = 'sj_01J00000000000000000000042';
    const lines = await runWithHeldEntry(
      [
        {
          database: 'aihub',
          id: heldId,
          act: 'organization.suspended',
          organization_id: 'org_local-development',
          user_account_id: null,
          recorded_at: '2026-12-20T09:00:00.000001Z',
          state: {},
        },
        {
          database: 'aihub',
          id: 'sj_01J00000000000000000000043',
          act: 'organization.restored',
          organization_id: 'org_local-development',
          user_account_id: null,
          recorded_at: '2026-12-20T09:00:00.000002Z',
          state: {},
        },
      ],
      heldId,
    );
    expect(
      lines.some((line) =>
        line.includes('"command":"org:restore --org org_local-development'),
      ),
    ).toBe(true);
  });

  it('prints a Customer End-User operation id beside its runnable Lift command', async () => {
    const operationId = 'eue_01J00000000000000000000000';
    const record = {
      database: 'aihub',
      id: 'sj_01J00000000000000000000045',
      act: 'customer_end_user.erasure_abandoned',
      organization_id: 'org_local-development',
      user_account_id: null,
      recorded_at: '2026-12-20T09:00:00.000001Z',
      state: {
        endUserId: 'customer-private-id',
        operationId,
      },
    };
    await withFence(
      JSON.stringify(record),
      true,
      runnerClient(async () => 1),
      async (command, lines) => {
        await expect(command).resolves.toMatchObject({ unresolved: 0 });
        const withdrawn = lines.find((line) =>
          line.includes('security_journal_withdrawn_after_restore_point'),
        );
        const output = JSON.parse(withdrawn ?? 'null') as {
          entries?: readonly Record<string, unknown>[];
        };
        expect(output.entries?.[0]).toMatchObject({
          operation_id: operationId,
        });
        expect(output.entries?.[0]?.['command']).not.toContain(
          'customer-private-id',
        );
        expect(output.entries?.[0]?.['command']).not.toContain(operationId);
      },
    );
  });

  it('does not offer a Lift command when a later restriction still applies', async () => {
    const records = [
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000051',
        act: 'organization.restored',
        organization_id: 'org_local-development',
        user_account_id: null,
        recorded_at: '2026-12-20T09:00:00.000001Z',
        state: {},
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000052',
        act: 'organization.suspended',
        organization_id: 'org_local-development',
        user_account_id: null,
        recorded_at: '2026-12-20T09:00:00.000002Z',
        state: {},
      },
    ];
    const client = runnerClient(async () => 1);
    await withFence(
      JSON.stringify(records[0]) + '\n' + JSON.stringify(records[1]),
      true,
      client,
      async (command, lines) => {
        await expect(command).resolves.toMatchObject({ unresolved: 0 });
        const withdrawn = lines.find((line) =>
          line.includes('security_journal_withdrawn_after_restore_point'),
        );
        expect(withdrawn).toContain('"entries":[]');
      },
    );
  });

  it('suppresses every Lift when its paired later restriction remains', () => {
    const lifts: SecurityJournalPayloadRecord[] = [
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000071',
        recordedAt: '2026-12-20T09:00:00.000001Z',
        entry: {
          act: 'organization.restored',
          organizationId: 'org_a',
          state: {},
        },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000072',
        recordedAt: '2026-12-20T09:00:00.000001Z',
        entry: { act: 'user.restored', userAccountId: 'usr_a', state: {} },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000073',
        recordedAt: '2026-12-20T09:00:00.000001Z',
        entry: {
          act: 'user.verification_reopened',
          userAccountId: 'usr_a',
          state: {},
        },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000074',
        recordedAt: '2026-12-20T09:00:00.000001Z',
        entry: {
          act: 'writing_embed_origin.added',
          organizationId: 'org_a',
          state: {
            embedId: 'emb_a',
            environment: 'production',
            origin: 'https://a.example',
          },
        },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000075',
        recordedAt: '2026-12-20T09:00:00.000001Z',
        entry: {
          act: 'customer_end_user.erasure_abandoned',
          organizationId: 'org_a',
          state: { endUserId: 'customer-a', operationId: 'op-a' },
        },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000076',
        recordedAt: '2026-12-20T09:00:00.000001Z',
        entry: { act: 'user.restored', userAccountId: 'usr_b', state: {} },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000077',
        recordedAt: '2026-12-20T09:00:00.000001Z',
        entry: {
          act: 'user.verification_reopened',
          userAccountId: 'usr_c',
          state: {},
        },
      },
    ];
    const restrictions: SecurityJournalPayloadRecord[] = [
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000081',
        recordedAt: '2026-12-20T09:00:00.000002Z',
        entry: {
          act: 'organization.suspended',
          organizationId: 'org_a',
          state: {},
        },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000082',
        recordedAt: '2026-12-20T09:00:00.000002Z',
        entry: { act: 'user.disabled', userAccountId: 'usr_a', state: {} },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000083',
        recordedAt: '2026-12-20T09:00:00.000002Z',
        entry: { act: 'user.disabled', userAccountId: 'usr_a', state: {} },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000084',
        recordedAt: '2026-12-20T09:00:00.000002Z',
        entry: {
          act: 'writing_embed_origin.removed',
          organizationId: 'org_a',
          state: {
            embedId: 'emb_a',
            environment: 'production',
            origin: 'https://a.example',
          },
        },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000085',
        recordedAt: '2026-12-20T09:00:00.000002Z',
        entry: {
          act: 'customer_end_user.erasure_started',
          organizationId: 'org_a',
          state: { endUserId: 'customer-a', operationId: 'op-a' },
        },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000086',
        recordedAt: '2026-12-20T09:00:00.000002Z',
        entry: {
          act: 'user.closed',
          userAccountId: 'usr_b',
          state: { reason: 'operator_decision' },
        },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000087',
        recordedAt: '2026-12-20T09:00:00.000002Z',
        entry: {
          act: 'user.erasure_started',
          userAccountId: 'usr_c',
          state: {},
        },
      },
    ];
    for (const [index, lift] of lifts.entries())
      expect(
        isWithdrawnLift(
          lift,
          [lift, restrictions[index]!],
          [lift, restrictions[index]!],
        ),
      ).toBe(false);
  });

  it('lists only the final Lift when it is the remaining operator action', () => {
    const organization = (
      acts: readonly ('organization.restored' | 'organization.suspended')[],
    ): SecurityJournalPayloadRecord[] =>
      acts.map((act, index) => ({
        database: 'aihub',
        id: `sj_01J0000000000000000000009${index}`,
        recordedAt: `2026-12-20T09:00:00.00000${index + 1}Z`,
        entry: { act, organizationId: 'org_a', state: {} },
      }));
    for (const [acts, expected] of [
      [
        [
          'organization.restored',
          'organization.suspended',
          'organization.restored',
        ],
        [false, false, true],
      ],
      [
        ['organization.suspended', 'organization.restored'],
        [false, false],
      ],
      [['organization.restored'], [true]],
      [
        ['organization.restored', 'organization.suspended'],
        [false, false],
      ],
    ] as const) {
      const records = organization(acts);
      expect(
        records.map((record) => isWithdrawnLift(record, records, records)),
      ).toEqual(expected);
    }

    const embeds: SecurityJournalPayloadRecord[] = [
      'writing_embed_origin.added',
      'writing_embed_origin.removed',
      'writing_embed_origin.added',
    ].map((act, index) => ({
      database: 'aihub',
      id: `sj_01J0000000000000000000008${index}`,
      recordedAt: `2026-12-20T09:00:00.00000${index + 1}Z`,
      entry: {
        act: act as
          | 'writing_embed_origin.added'
          | 'writing_embed_origin.removed',
        organizationId: 'org_a',
        state: {
          embedId: 'emb_a',
          environment: 'production',
          origin: 'https://a.example',
        },
      },
    }));
    expect(
      embeds.map((record) => isWithdrawnLift(record, embeds, embeds)),
    ).toEqual([false, false, true]);
  });

  it('hides an End-User abandon only for a later start of the same Organization and subject', () => {
    const abandon = (
      organizationId: string,
      endUserId: string,
    ): SecurityJournalPayloadRecord => ({
      database: 'aihub',
      id: 'sj_01J00000000000000000000101',
      recordedAt: '2026-12-20T09:00:00.000001Z',
      entry: {
        act: 'customer_end_user.erasure_abandoned',
        organizationId,
        state: { endUserId, operationId: 'operation-1' },
      },
    });
    const start = (
      organizationId: string,
      endUserId: string,
    ): SecurityJournalPayloadRecord => ({
      database: 'aihub',
      id: 'sj_01J00000000000000000000102',
      recordedAt: '2026-12-20T09:00:00.000002Z',
      entry: {
        act: 'customer_end_user.erasure_started',
        organizationId,
        state: { endUserId, operationId: 'operation-2' },
      },
    });
    const lift = abandon('org_a', 'customer-a');
    expect(
      isWithdrawnLift(lift, [lift, start('org_a', 'customer-a')], [lift]),
    ).toBe(false);
    expect(
      isWithdrawnLift(lift, [lift, start('org_b', 'customer-a')], [lift]),
    ).toBe(true);
    expect(
      isWithdrawnLift(lift, [lift, start('org_a', 'customer-b')], [lift]),
    ).toBe(true);
  });

  it('reports read and dropped counts, and omits a Lift whose restriction it cancels', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'security-journal-reapply-'));
    const markerPath = join(directory, 'fence');
    writeFileSync(
      markerPath,
      'restore_point=2026-12-20T09:00:00.000Z\nfence_time=2026-12-20T09:10:00.000Z\n',
    );
    const lines: string[] = [];
    const payload = [
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000001',
        act: 'organization.suspended',
        organization_id: 'org_local-development',
        user_account_id: null,
        recorded_at: '2026-12-20T07:00:00.000001Z',
        state: {},
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000002',
        act: 'user.disabled',
        organization_id: null,
        user_account_id: 'usr_01J00000000000000000000001',
        recorded_at: '2026-12-20T09:01:00.000001Z',
        state: {},
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000003',
        act: 'user.restored',
        organization_id: null,
        user_account_id: 'usr_01J00000000000000000000001',
        recorded_at: '2026-12-20T09:02:00.000001Z',
        state: {},
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n');
    const fake = runnerClient(async () => 1);
    try {
      await expect(
        runSecurityJournalReapplyCommand({
          databaseUrl: '',
          database: 'aihub',
          actor: 'operator',
          since: '2026-12-20T09:00:00.000Z',
          apply: false,
          allowEmpty: false,
          payload,
          env: { AIHUB_RESTORE_FENCE_MARKER: markerPath },
          emit: (line) => lines.push(line),
          client: fake,
        }),
      ).resolves.toMatchObject({ unresolved: 0 });
      expect(
        lines.some((line) =>
          line.includes('"count_read":3,"count_dropped_before_boundary":1'),
        ),
      ).toBe(true);
      expect(lines.some((line) => line.includes('"entries":[]}'))).toBe(true);
      const counts = lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((line) => line['event'] === 'security_journal_reapply');
      expect(counts).toMatchObject({
        cancelled: 1,
        nothing_to_do: 1,
        held: 0,
        unresolved: 0,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

function terminalRestrictionOutcome(
  restriction: SecurityJournalPayloadRecord,
  lift: SecurityJournalPayloadRecord,
): string | undefined {
  return netSecurityJournalEntries([restriction, lift])[0]?.outcome;
}

it('keeps a user closure applied after a later restore', () => {
  expect(
    terminalRestrictionOutcome(
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000991',
        recordedAt: '2026-12-20T09:00:00.000001Z',
        entry: {
          act: 'user.closed',
          userAccountId: 'usr_terminal',
          state: { reason: 'operator_decision' },
        },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000992',
        recordedAt: '2026-12-20T09:00:00.000002Z',
        entry: {
          act: 'user.restored',
          userAccountId: 'usr_terminal',
          state: {},
        },
      },
    ),
  ).toBe('apply');
});

it('keeps erasure started applied after verification is reopened', () => {
  expect(
    terminalRestrictionOutcome(
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000993',
        recordedAt: '2026-12-20T09:00:00.000001Z',
        entry: {
          act: 'user.erasure_started',
          userAccountId: 'usr_terminal',
          state: {},
        },
      },
      {
        database: 'aihub',
        id: 'sj_01J00000000000000000000994',
        recordedAt: '2026-12-20T09:00:00.000002Z',
        entry: {
          act: 'user.verification_reopened',
          userAccountId: 'usr_terminal',
          state: {},
        },
      },
    ),
  ).toBe('apply');
});
