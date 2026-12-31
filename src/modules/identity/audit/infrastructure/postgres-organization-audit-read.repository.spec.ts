import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { ListOrganizationAuditEventsInput } from '@/modules/identity/audit/application/organization-audit-event-read.port';
import {
  type QueryHandle,
  prismaFromQueryFake,
  rawParamValue,
} from '@/modules/persistence/testing/query-fake-client';

import type { PostgresIdentityQueryClient } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import type {
  PostgresRawParameter,
  PostgresRawRow,
  PostgresRawValue,
} from '@/modules/persistence/persistence.module';
import { PostgresOrganizationAuditReadRepository } from './postgres-organization-audit-read.repository';

const ORGANIZATION_ID = 'org_acme';
const USER_ID = 'usr_01J00000000000000000000000';
const TARGET_USER_ID = 'usr_01J0000000000000000000000T';

class FakePostgres implements PostgresIdentityQueryClient {
  readonly queries: Array<{
    text: string;
    values: readonly PostgresRawParameter[];
  }> = [];
  result: readonly PostgresRawRow[] = [];
  failure: Error | undefined;

  query(
    text: string,
    values: readonly PostgresRawParameter[],
  ): Promise<readonly PostgresRawRow[]> {
    this.queries.push({ text, values });
    if (this.failure !== undefined) {
      return Promise.reject(this.failure);
    }
    return Promise.resolve(this.result);
  }

  /** The audit read runs in the Organization seam's transaction. */
  transaction<T>(callback: (handle: QueryHandle) => Promise<T>): Promise<T> {
    return callback({
      query: (text, values) =>
        text.includes('set_config')
          ? Promise.resolve([])
          : this.query(text, values),
    });
  }
}

function row(overrides: Record<string, PostgresRawValue> = {}): PostgresRawRow {
  return {
    id: 'oae_01J00000000000000000000001',
    action: 'membership.disabled',
    outcome: 'applied',
    actor_source: 'authenticated_user',
    target_type: 'membership',
    target_label: 'grace',
    detail: { role: 'member', fromStatus: 'active', toStatus: 'disabled' },
    actor_username: 'ada',
    request_id: 'req_01J0000000000000000000000X',
    occurred_at: new Date('2026-09-21T08:00:00.000Z'),
    ...overrides,
  };
}

function input(
  overrides: Partial<ListOrganizationAuditEventsInput> = {},
): ListOrganizationAuditEventsInput {
  return {
    context: createRequestContext({
      requestId: 'req_01J00000000000000000000000',
      receivedAt: new Date('2026-09-22T00:00:00.000Z'),
      deadlineMs: 5_000,
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
      scopes: [],
    }),
    organizationId: ORGANIZATION_ID,
    filter: {},
    limit: 10,
    ...overrides,
  };
}

describe('PostgresOrganizationAuditReadRepository', () => {
  /**
   * The HTTP seam cannot prove this: it mocks the port, and the record type it
   * mocks structurally cannot hold a durable target identifier. The mapper is
   * the only place a real row — which does carry one, and carries a User
   * Account ID in it for a membership target — is turned into what ships.
   */
  it('never surfaces the durable target identifier, which is a user account id', async () => {
    const client = new FakePostgres();
    client.result = [
      row({ target_id: TARGET_USER_ID, actor_user_account_id: USER_ID }),
    ];

    const events = await new PostgresOrganizationAuditReadRepository(
      prismaFromQueryFake(client),
    ).listAuditEvents(input());

    expect(events[0]?.actorSource).toBe('authenticated_user');
    expect(JSON.stringify(events)).not.toContain(TARGET_USER_ID);
    expect(JSON.stringify(events)).not.toContain('usr_');
    expect(events[0]).not.toHaveProperty('targetId');
    expect(events[0]).not.toHaveProperty('target_id');
    expect(events[0]).not.toHaveProperty('actorUserAccountId');
  });

  /**
   * A trail with a silent hole is worse than an error: a reader cannot tell a
   * dropped event from one that never happened, which is the whole point of
   * the record. The open-invitation listing refuses partial metadata for the
   * same reason.
   */
  /**
   * An action this release does not know fails the whole page, so the reader
   * ships one release before the command that records it (ADR-0128, #146).
   */
  it('reads a commercial terms change before any release records one', async () => {
    const client = new FakePostgres();
    client.result = [
      row({
        action: 'organization.terms_changed',
        actor_source: 'self_declared_operator',
        target_type: 'organization',
        target_label: 'Acme',
        detail: { terms: ['monthly_request_quota'] },
      }),
    ];

    await expect(
      new PostgresOrganizationAuditReadRepository(
        prismaFromQueryFake(client),
      ).listAuditEvents(input()),
    ).resolves.toMatchObject([
      {
        action: 'organization.terms_changed',
        targetLabel: 'Acme',
        detail: { terms: ['monthly_request_quota'] },
      },
    ]);
  });

  it('reads the Security journal replay stamp through the audit mapper', async () => {
    const client = new FakePostgres();
    const entryId = 'sj_01J00000000000000000000001';
    const recordedAt = '2026-09-21T08:00:00.123456Z';
    client.result = [
      row({
        action: 'organization.suspended',
        actor_source: 'self_declared_operator',
        target_type: 'organization',
        detail: {
          name: 'Acme',
          securityJournalEntryId: entryId,
          securityJournalRecordedAt: recordedAt,
        },
      }),
    ];

    await expect(
      new PostgresOrganizationAuditReadRepository(
        prismaFromQueryFake(client),
      ).listAuditEvents(input()),
    ).resolves.toMatchObject([
      {
        action: 'organization.suspended',
        detail: {
          securityJournalEntryId: entryId,
          securityJournalRecordedAt: recordedAt,
        },
      },
    ]);
  });

  it('fails the whole page on a malformed row rather than dropping it', async () => {
    const client = new FakePostgres();
    client.result = [row(), row({ action: 'membership.teleported' })];

    await expect(
      new PostgresOrganizationAuditReadRepository(
        prismaFromQueryFake(client),
      ).listAuditEvents(input()),
    ).rejects.toThrow('Identity data is invalid');
  });

  it('fails the whole page when the actor projection is unresolvable', async () => {
    const client = new FakePostgres();
    client.result = [row({ actor_username: null })];

    await expect(
      new PostgresOrganizationAuditReadRepository(
        prismaFromQueryFake(client),
      ).listAuditEvents(input()),
    ).rejects.toThrow('Identity data is invalid');
  });

  it('fails the whole page when the actor source is not recognized', async () => {
    const client = new FakePostgres();
    client.result = [row({ actor_source: 'operator_claimed_admin' })];

    await expect(
      new PostgresOrganizationAuditReadRepository(
        prismaFromQueryFake(client),
      ).listAuditEvents(input()),
    ).rejects.toThrow('Identity data is invalid');
  });

  it('returns the durable unknown marker for events written before provenance was recorded', async () => {
    const client = new FakePostgres();
    client.result = [row({ actor_source: 'legacy_unknown' })];

    const events = await new PostgresOrganizationAuditReadRepository(
      prismaFromQueryFake(client),
    ).listAuditEvents(input());

    expect(events[0]?.actorSource).toBe('legacy_unknown');
  });

  it('keeps a redacted label as an absent label rather than a broken row', async () => {
    const client = new FakePostgres();
    client.result = [row({ target_label: null })];

    const events = await new PostgresOrganizationAuditReadRepository(
      prismaFromQueryFake(client),
    ).listAuditEvents(input());

    expect(events).toHaveLength(1);
    expect(events[0]?.targetLabel).toBeNull();
  });

  it('forwards the cursor position used to continue the next page', async () => {
    const client = new FakePostgres();
    const occurredAt = new Date('2026-09-21T08:00:00.000Z');
    client.result = [row()];

    const events = await new PostgresOrganizationAuditReadRepository(
      prismaFromQueryFake(client),
    ).listAuditEvents(
      input({ after: { occurredAt, id: 'oae_01J00000000000000000000001' } }),
    );

    expect(events.map((event) => event.id)).toEqual([row()['id']]);
    const values = client.queries[0]?.values.map(rawParamValue);
    expect(values).toContain(occurredAt);
    expect(values).toContain('oae_01J00000000000000000000001');
  });

  it('leaves every filter unbound when none was asked for', async () => {
    const client = new FakePostgres();

    await new PostgresOrganizationAuditReadRepository(
      prismaFromQueryFake(client),
    ).listAuditEvents(input());

    // Positions 2..7 are the cursor pair and the four filters; all null means
    // the query reads the whole trail for this organization.
    expect(client.queries[0]?.values.slice(1, 7)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it('refuses an organization the request context does not name', async () => {
    const client = new FakePostgres();

    await expect(
      new PostgresOrganizationAuditReadRepository(
        prismaFromQueryFake(client),
      ).listAuditEvents(input({ organizationId: 'org_other' })),
    ).rejects.toThrow('Identity organization audit input is invalid');
    expect(client.queries).toHaveLength(0);
  });

  it('requires an Organization in the request context', async () => {
    const client = new FakePostgres();

    await expect(
      new PostgresOrganizationAuditReadRepository(
        prismaFromQueryFake(client),
      ).listAuditEvents(
        input({
          context: createRequestContext({
            requestId: 'req_01J00000000000000000000000',
            receivedAt: new Date('2026-09-22T00:00:00.000Z'),
            deadlineMs: 5_000,
            userId: USER_ID,
            scopes: [],
          }),
        }),
      ),
    ).rejects.toMatchObject({
      message: 'Identity organization audit input is invalid',
    });
    expect(client.queries).toHaveLength(0);
  });

  it('reports an unavailable store without leaking the driver error', async () => {
    const client = new FakePostgres();
    client.failure = new Error('connection terminated: password=hunter2');

    await expect(
      new PostgresOrganizationAuditReadRepository(
        prismaFromQueryFake(client),
      ).listAuditEvents(input()),
    ).rejects.toThrow('Identity store is unavailable');
  });
});
