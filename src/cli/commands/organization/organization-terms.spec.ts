import type {
  OrganizationTermsPort,
  SetOrganizationTermsInput,
  SetOrganizationTermsResult,
} from '@/modules/identity/organizations/application/organization-terms.port';
import {
  type SetOrganizationTermsCliInput,
  runSetOrganizationTermsCommand,
} from './organization-terms';

class FakeRepository implements OrganizationTermsPort {
  readonly calls: SetOrganizationTermsInput[] = [];
  closed = false;
  constructor(private readonly result: SetOrganizationTermsResult) {}
  async setTerms(input: SetOrganizationTermsInput) {
    this.calls.push(input);
    return this.result;
  }
  async close() {
    this.closed = true;
  }
}

async function run(
  result: SetOrganizationTermsResult,
  overrides: Partial<SetOrganizationTermsCliInput> = {},
) {
  const repository = new FakeRepository(result);
  const lines: string[] = [];
  const purged: (readonly string[])[] = [];
  const failures: string[] = [];
  const outcome = await runSetOrganizationTermsCommand({
    databaseUrl: 'postgres://unused',
    redisUrl: 'redis://unused',
    organizationId: 'org_acme',
    actorUsername: 'aihub-ops-alice',
    terms: { monthlyRequestQuota: 1000 },
    repository,
    purge: async (hashes) => {
      purged.push(hashes);
    },
    recordRedisFailure: async (seam) => {
      failures.push(seam);
    },
    emit: (line) => lines.push(line),
    now: () => new Date('2026-12-24T03:00:00.000Z'),
    ...overrides,
  });
  return { outcome, repository, output: lines.join('\n'), purged, failures };
}

describe('runSetOrganizationTermsCommand', () => {
  it('passes only the named terms, prints old and new values, and purges every key', async () => {
    const terms = { entitlements: ['writing'], monthlyRequestQuota: null };
    const { outcome, repository, output, purged } = await run(
      {
        kind: 'changed',
        changes: [
          {
            term: 'entitlements',
            from: ['writing', 'speaking'],
            to: ['writing'],
          },
          { term: 'monthly_request_quota', from: 0, to: null },
        ],
        keyHashes: ['aa', 'bb'],
      },
      { terms },
    );

    expect(outcome).toBe('changed');
    expect(repository.calls).toHaveLength(1);
    expect(repository.calls[0]).toMatchObject({
      organizationId: 'org_acme',
      actorUsername: 'aihub-ops-alice',
      occurredAt: new Date('2026-12-24T03:00:00.000Z'),
    });
    expect(repository.calls[0]?.terms).toEqual(terms);
    expect(repository.closed).toBe(true);
    expect(output).toContain('entitlements: writing,speaking -> writing');
    expect(output).toContain('monthly_request_quota: 0 -> none');
    expect(output).toMatch(
      /Changed the terms of org_acme; recorded as req_[0-9A-HJKMNP-TV-Z]{26}\./,
    );
    expect(purged).toEqual([['aa', 'bb']]);
  });

  it('records nothing for terms already held and still purges', async () => {
    const { outcome, output, purged } = await run({
      kind: 'unchanged',
      keyHashes: ['aa'],
    });

    expect(outcome).toBe('unchanged');
    expect(output).toContain('already holds these terms; nothing was recorded');
    expect(purged).toEqual([['aa']]);
  });

  it.each([
    ['no term', {}, 'terms_missing', 'Name at least one term'],
    [
      'an entitlement the catalog does not publish',
      { entitlements: ['writing', 'admin'] },
      'entitlement_invalid',
      'Unknown entitlement admin; supported: ',
    ],
  ] as const)(
    'refuses %s without opening the database',
    async (_, terms, kind, message) => {
      const { outcome, repository, output, purged } = await run(
        { kind: 'unchanged', keyHashes: [] },
        { terms },
      );

      expect(outcome).toBe(kind);
      expect(output).toContain(message);
      expect(repository.calls).toEqual([]);
      expect(purged).toEqual([]);
    },
  );

  it('accepts sandbox_standing, so replacing the list does not have to drop it', async () => {
    const { repository } = await run(
      { kind: 'unchanged', keyHashes: [] },
      { terms: { entitlements: ['writing', 'sandbox_standing'] } },
    );
    expect(repository.calls[0]?.terms.entitlements).toEqual([
      'writing',
      'sandbox_standing',
    ]);
  });

  it.each([
    ['organization_not_found', 'Organization org_acme was not found.'],
    ['actor_invalid', 'aihub-ops-alice is not an active AIHUB User Account.'],
  ] as const)('names %s and purges nothing', async (kind, message) => {
    const { outcome, output, purged } = await run({ kind });

    expect(outcome).toBe(kind);
    expect(output).toBe(message);
    expect(purged).toEqual([]);
  });

  it('reports a failed purge with the 60-second ceiling, not as a failed change', async () => {
    const { outcome, output, failures } = await run(
      { kind: 'changed', changes: [], keyHashes: ['aa'] },
      {
        purge: async () => {
          throw new Error('Redis unavailable');
        },
      },
    );

    expect(outcome).toBe('changed');
    expect(output).toContain('may take up to 60 seconds');
    expect(failures).toEqual(['api_key_cache']);
  });

  it('reports an unconfigured cache with the 60-second ceiling', async () => {
    const { outcome, output, purged } = await run(
      { kind: 'changed', changes: [], keyHashes: ['aa'] },
      { redisUrl: undefined },
    );

    expect(outcome).toBe('changed');
    expect(output).toContain('REDIS_URL is unset');
    expect(output).toContain('may take up to 60 seconds');
    expect(purged).toEqual([]);
  });
});
