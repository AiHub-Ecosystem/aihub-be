import type {
  PostgresJsonValue,
  PostgresRawParameter,
} from '@/modules/persistence/persistence.module';
import {
  type QueryHandle,
  type QueryResultRows,
  prismaFromQueryFake,
  rawParamValue,
} from '@/modules/persistence/testing/query-fake-client';
import type { OrganizationErasureAccess } from '@/modules/privacy/application/end-user-erasure-requests.port';
import { PostgresEndUserErasureRepository } from './postgres-end-user-erasure.repository';

class ErasureFake implements QueryHandle {
  activeOperationId: string | undefined;
  abandonOperationId: string | undefined;
  failJournal = false;
  createdAt = new Date('2026-12-29T10:00:00.000Z');
  updatedAt = new Date('2026-12-29T10:05:00.000Z');
  workflowStatus = 'in_progress';
  readonly queries: Array<{
    text: string;
    values: readonly PostgresRawParameter[];
  }> = [];
  readonly journal: Array<readonly PostgresRawParameter[]> = [];

  query(
    text: string,
    values: readonly PostgresRawParameter[],
  ): Promise<QueryResultRows> {
    this.queries.push({ text, values });
    if (text.includes('INSERT INTO security_journal')) {
      if (this.failJournal) {
        return Promise.reject(new Error('journal unavailable'));
      }
      this.journal.push(values);
      return Promise.resolve([]);
    }
    if (text.includes('INSERT INTO end_user_erasure_workflows')) {
      const operationId = rawParamValue(values[0] ?? null);
      if (typeof operationId !== 'string')
        throw new Error('expected an operation id');
      this.activeOperationId = operationId;
      return Promise.resolve([]);
    }
    if (
      text.includes('SELECT status, created_at FROM end_user_erasure_workflows')
    ) {
      return Promise.resolve([
        { status: this.workflowStatus, created_at: this.createdAt },
      ]);
    }
    if (
      text.includes(
        'SELECT operation_id, status, created_at, updated_at, completed_at',
      )
    ) {
      return Promise.resolve(
        this.activeOperationId === undefined ||
          rawParamValue(values[0] ?? null) !== 'org_acme' ||
          rawParamValue(values[1] ?? null) !== this.activeOperationId
          ? []
          : [
              {
                operation_id: this.activeOperationId,
                status: this.workflowStatus,
                created_at: this.createdAt,
                updated_at: this.updatedAt,
                completed_at: null,
              },
            ],
      );
    }
    if (text.includes('SELECT environment, step_name, status, updated_at')) {
      return Promise.resolve([
        {
          environment: 'production',
          step_name: 'drain',
          status: 'pending',
          updated_at: this.updatedAt,
        },
      ]);
    }
    if (text.includes('SELECT operation_id FROM end_user_erasure_workflows')) {
      return Promise.resolve(
        this.activeOperationId === undefined
          ? []
          : [{ operation_id: this.activeOperationId }],
      );
    }
    if (text.includes('UPDATE end_user_erasure_workflows')) {
      return Promise.resolve(
        this.abandonOperationId === undefined
          ? []
          : [{ operation_id: this.abandonOperationId }],
      );
    }
    return Promise.resolve([]);
  }

  transaction<T>(callback: (handle: QueryHandle) => Promise<T>): Promise<T> {
    return callback(this);
  }
}

function parseState(
  value: PostgresRawParameter | undefined,
): PostgresJsonValue {
  const encoded = rawParamValue(value ?? null);
  if (typeof encoded !== 'string')
    throw new Error('expected a serialized journal state');
  return JSON.parse(encoded) as PostgresJsonValue;
}

function repositoryOver(
  fake: ErasureFake,
  organizationAccess?: OrganizationErasureAccess,
) {
  return new PostgresEndUserErasureRepository(
    prismaFromQueryFake(fake),
    organizationAccess,
  );
}

function createOrganizationAccess(options?: {
  authorized?: boolean;
  failAudit?: boolean;
}) {
  const audits: unknown[] = [];
  const access: OrganizationErasureAccess = {
    authorizeActiveManager: async () => options?.authorized ?? true,
    recordStartedAudit: async (_transaction, input) => {
      if (options?.failAudit === true) {
        throw new Error('audit unavailable');
      }
      audits.push(input);
    },
  };
  return { audits, access };
}

const START_INPUT = {
  organizationId: 'org_acme',
  endUserId: 'eu_01J00000000000000000000000',
  reason: 'subject request free text',
  requestedBy: 'operator_alice',
};

const ORG_START_INPUT = {
  organizationId: 'org_acme',
  endUserId: 'eu_01J00000000000000000000000',
  reference: 'TICKET-42',
  actorUserId: 'usr_01J00000000000000000000001',
  requestId: 'req_01J00000000000000000000002',
  occurredAt: new Date('2026-12-29T10:00:00.000Z'),
};

const SUBJECT = {
  organizationId: 'org_acme',
  endUserId: 'eu_01J00000000000000000000000',
};

describe('PostgresEndUserErasureRepository Security journal', () => {
  it('writes customer_end_user.erasure_started with the end-user and operation ids', async () => {
    const fake = new ErasureFake();

    const result = await repositoryOver(fake).start(START_INPUT);

    expect(result.created).toBe(true);
    expect(fake.journal).toHaveLength(1);
    const [id, act, organizationId, userAccountId, state] = fake.journal[0]!;
    expect(id).toMatch(/^sj_/);
    expect(act).toBe('customer_end_user.erasure_started');
    expect(organizationId).toBe('org_acme');
    expect(userAccountId).toBeNull();
    expect(parseState(state)).toEqual({
      endUserId: START_INPUT.endUserId,
      operationId: result.operationId,
    });
    expect(JSON.stringify(fake.journal[0])).not.toContain(START_INPUT.reason);
  });

  it('writes nothing when an active workflow already exists', async () => {
    const fake = new ErasureFake();
    fake.activeOperationId = 'eue_existing';

    await expect(repositoryOver(fake).start(START_INPUT)).resolves.toEqual({
      operationId: 'eue_existing',
      created: false,
    });
    expect(fake.journal).toHaveLength(0);
  });

  it('writes customer_end_user.erasure_abandoned when a workflow is abandoned', async () => {
    const fake = new ErasureFake();
    fake.abandonOperationId = 'eue_abandoned';

    await expect(
      repositoryOver(fake).abandon(SUBJECT, 'operator_alice', 'free text'),
    ).resolves.toBe(true);

    expect(fake.journal).toHaveLength(1);
    const [, act, organizationId, userAccountId, state] = fake.journal[0]!;
    expect(act).toBe('customer_end_user.erasure_abandoned');
    expect(organizationId).toBe('org_acme');
    expect(userAccountId).toBeNull();
    expect(parseState(state)).toEqual({
      endUserId: SUBJECT.endUserId,
      operationId: 'eue_abandoned',
    });
  });

  it('writes nothing when there is no fenced workflow to abandon', async () => {
    const fake = new ErasureFake();

    await expect(
      repositoryOver(fake).abandon(SUBJECT, 'operator_alice', 'free text'),
    ).resolves.toBe(false);
    expect(fake.journal).toHaveLength(0);
  });

  it('fails workflow creation when the journal insert fails', async () => {
    const fake = new ErasureFake();
    fake.failJournal = true;

    await expect(repositoryOver(fake).start(START_INPUT)).rejects.toThrow(
      'journal unavailable',
    );
  });

  it('fails abandonment when the journal insert fails', async () => {
    const fake = new ErasureFake();
    fake.abandonOperationId = 'eue_abandoned';
    fake.failJournal = true;

    await expect(
      repositoryOver(fake).abandon(SUBJECT, 'operator_alice', 'free text'),
    ).rejects.toThrow('journal unavailable');
  });

  it('writes the audit event and journal entry in one organization transaction when created', async () => {
    const fake = new ErasureFake();
    const { audits, access } = createOrganizationAccess();

    const result = await repositoryOver(fake, access).startForOrganization(
      ORG_START_INPUT,
    );

    expect(result.kind).toBe('started');
    if (result.kind !== 'started') throw new Error('expected started');
    expect(result.operationId).toMatch(/^eue_/);
    expect(result).toEqual({
      kind: 'started',
      operationId: result.operationId,
      status: 'in_progress',
      created: true,
      createdAt: fake.createdAt,
    });
    expect(fake.queries[0]?.text).toContain('set_config');
    expect(fake.queries[0]?.values).toEqual([
      'aihub.organization_id',
      'org_acme',
    ]);
    expect(fake.journal).toHaveLength(1);
    expect(audits).toEqual([
      {
        organizationId: 'org_acme',
        actorUserId: ORG_START_INPUT.actorUserId,
        operationId: result.operationId,
        requestId: ORG_START_INPUT.requestId,
        occurredAt: ORG_START_INPUT.occurredAt,
      },
    ]);
    expect(JSON.stringify(audits[0])).not.toContain(ORG_START_INPUT.endUserId);
    expect(JSON.stringify(audits[0])).not.toContain(ORG_START_INPUT.reference);
  });

  it('returns the existing active operation without writing journal or audit events', async () => {
    const fake = new ErasureFake();
    fake.activeOperationId = 'eue_01J00000000000000000000099';
    fake.workflowStatus = 'action_required';
    const { audits, access } = createOrganizationAccess();

    const result = await repositoryOver(fake, access).startForOrganization(
      ORG_START_INPUT,
    );

    expect(result).toEqual({
      kind: 'started',
      operationId: 'eue_01J00000000000000000000099',
      status: 'action_required',
      created: false,
      createdAt: fake.createdAt,
    });
    expect(fake.journal).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('refuses an unauthorized caller before writing', async () => {
    const fake = new ErasureFake();
    const { audits, access } = createOrganizationAccess({ authorized: false });
    await expect(
      repositoryOver(fake, access).startForOrganization(ORG_START_INPUT),
    ).resolves.toEqual({ kind: 'caller_not_authorized' });
    expect(fake.journal).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('fails workflow creation when the organization audit insert fails', async () => {
    const fake = new ErasureFake();
    const { access } = createOrganizationAccess({ failAudit: true });

    await expect(
      repositoryOver(fake, access).startForOrganization(ORG_START_INPUT),
    ).rejects.toThrow('audit unavailable');
  });

  it('reads only coarse workflow and step fields scoped by organization and operation', async () => {
    const fake = new ErasureFake();
    fake.activeOperationId = 'eue_01J00000000000000000000099';

    await expect(
      repositoryOver(fake).findForOrganization(
        'org_other',
        'eue_01J00000000000000000000099',
      ),
    ).resolves.toBeUndefined();

    await expect(
      repositoryOver(fake).findForOrganization(
        'org_acme',
        'eue_01J00000000000000000000099',
      ),
    ).resolves.toEqual({
      operationId: 'eue_01J00000000000000000000099',
      status: 'in_progress',
      createdAt: fake.createdAt,
      updatedAt: fake.updatedAt,
      completedAt: null,
      steps: [
        {
          environment: 'production',
          stepName: 'drain',
          status: 'pending',
          updatedAt: fake.updatedAt,
        },
      ],
    });
    const selectTexts = fake.queries.map((query) => query.text).join('\n');
    expect(selectTexts).not.toContain('completion_evidence');
    expect(selectTexts).not.toContain('last_error_code');
    expect(selectTexts).not.toContain('requested_by');
    expect(selectTexts).not.toContain('reason');
    expect(selectTexts).not.toContain('end_user_id');
  });
});
