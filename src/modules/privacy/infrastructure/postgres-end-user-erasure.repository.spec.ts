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
import { PostgresEndUserErasureRepository } from './postgres-end-user-erasure.repository';

class ErasureFake implements QueryHandle {
  activeOperationId: string | undefined;
  abandonOperationId: string | undefined;
  failJournal = false;
  readonly journal: Array<readonly PostgresRawParameter[]> = [];

  query(
    text: string,
    values: readonly PostgresRawParameter[],
  ): Promise<QueryResultRows> {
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

function repositoryOver(fake: ErasureFake) {
  return new PostgresEndUserErasureRepository(prismaFromQueryFake(fake));
}

const START_INPUT = {
  organizationId: 'org_acme',
  endUserId: 'eu_01J00000000000000000000000',
  reason: 'subject request free text',
  requestedBy: 'operator_alice',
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
});
