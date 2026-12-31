import { prismaFromLegacyUnsafe } from '@/modules/persistence/testing/query-fake-client';
import { PostgresOrganizationTermsRepository } from './postgres-organization-terms.repository';

const HELD = {
  name: 'Acme',
  entitlements: ['writing'],
  rateLimitRpm: 60,
  maxConcurrent: 5,
  monthlyRequestQuota: 0,
  hardStopOnQuota: true,
};
type FakeSqlValue =
  | string
  | number
  | boolean
  | Date
  | Uint8Array
  | null
  | object;
type FakeSqlRow = Record<string, FakeSqlValue>;
interface OrganizationUpdate {
  readonly where: { readonly id: string };
  readonly data: Record<string, FakeSqlValue>;
}

/** Answers the raw reads from a script and records the writes. */
function scriptedClient(...script: readonly (readonly FakeSqlRow[])[]) {
  const reads = [...script];
  const updates: OrganizationUpdate[] = [];
  const audits: (readonly FakeSqlValue[])[] = [];
  const transaction = {
    $queryRawUnsafe: async (text: string, ..._values: FakeSqlValue[]) =>
      text.includes('set_config') ? [] : (reads.shift() ?? []),
    $executeRawUnsafe: async (_text: string, ...values: FakeSqlValue[]) => {
      audits.push(values);
      return 1;
    },
    apiKey: { findMany: async () => [{ keyHash: Buffer.from('ab', 'hex') }] },
    organization: {
      update: async (args: OrganizationUpdate) => {
        updates.push(args);
        return {};
      },
    },
  };
  const client = prismaFromLegacyUnsafe({
    transaction: async <T>(callback: (tx: object) => Promise<T>) =>
      callback(transaction),
    close: async () => undefined,
  });
  return {
    repository: new PostgresOrganizationTermsRepository(client),
    updates,
    audits,
  };
}

const INPUT = {
  organizationId: 'org_acme',
  actorUsername: 'ops',
  requestId: 'req_01J00000000000000000000002',
  occurredAt: new Date('2026-12-24T03:00:00Z'),
};

describe('PostgresOrganizationTermsRepository', () => {
  it('writes only the named terms and audits their names, never a value', async () => {
    const { repository, updates, audits } = scriptedClient(
      [{ id: 'usr_ops' }],
      [HELD],
    );

    await expect(
      repository.setTerms({
        ...INPUT,
        terms: {
          entitlements: ['writing', 'speaking', 'speaking'],
          monthlyRequestQuota: 1000,
        },
      }),
    ).resolves.toMatchObject({ kind: 'changed', keyHashes: ['ab'] });

    expect(updates).toEqual([
      {
        where: { id: 'org_acme' },
        data: {
          entitlements: ['writing', 'speaking'],
          monthlyRequestQuota: 1000,
        },
      },
    ]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain('organization.terms_changed');
    expect(audits[0]).toContain(
      JSON.stringify({ terms: ['entitlements', 'monthly_request_quota'] }),
    );
  });

  it('writes nothing for terms already held and still returns the keys', async () => {
    const { repository, updates, audits } = scriptedClient(
      [{ id: 'usr_ops' }],
      [HELD],
    );

    await expect(
      repository.setTerms({ ...INPUT, terms: { hardStopOnQuota: true } }),
    ).resolves.toEqual({ kind: 'unchanged', keyHashes: ['ab'] });
    expect(updates).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('refuses a stored row it cannot read instead of overwriting it', async () => {
    const { repository, updates } = scriptedClient(
      [{ id: 'usr_ops' }],
      [{ ...HELD, rateLimitRpm: 'sixty' }],
    );

    await expect(
      repository.setTerms({ ...INPUT, terms: { maxConcurrent: 9 } }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(updates).toEqual([]);
  });
});
