import type {
  PostgresJsonValue,
  PostgresRawParameter,
} from '@/modules/persistence/persistence.module';
import {
  type QueryFake,
  ScriptedPrisma,
  prismaFromQueryFake,
  rawParamValue,
} from '@/modules/persistence/testing/query-fake-client';
import {
  securityJournalWrites,
  withFailingSecurityJournal,
} from '../../../../../../test/support/security-journal';
import { PostgresUserAccountErasureRepository } from './postgres-user-account-erasure.repository';

const USER_ID = 'usr_01J00000000000000000000000';

function repositoryOver(prisma: ScriptedPrisma, client = prisma.client()) {
  return new PostgresUserAccountErasureRepository(
    client,
    (async () => undefined) as never,
    {} as never,
  );
}

describe('PostgresUserAccountErasureRepository Security journal', () => {
  it('writes the complete user.erasure_started entry for its new workflow', async () => {
    let operationId = '';
    const statements: {
      text: string;
      values: readonly PostgresRawParameter[];
    }[] = [];
    const fake: QueryFake = {
      async query(text, values) {
        statements.push({ text, values });
        if (text.includes('INSERT INTO user_account_erasure_workflows')) {
          const id = values[0];
          if (typeof id !== 'string')
            throw new Error('expected an operation id');
          operationId = id;
        }
        if (
          text.includes(
            'SELECT operation_id FROM user_account_erasure_workflows',
          )
        ) {
          return [{ operation_id: operationId }];
        }
        return [];
      },
      async transaction(run) {
        return run(fake);
      },
    };

    await new PostgresUserAccountErasureRepository(
      prismaFromQueryFake(fake),
      (async () => undefined) as never,
      {} as never,
    ).beginWorkflow(USER_ID);

    const [entry] = statements
      .filter(({ text }) => text.includes('INSERT INTO security_journal'))
      .map(({ values }) => {
        const state = rawParamValue(values[4] ?? null);
        if (typeof state !== 'string')
          throw new Error('expected a serialized journal state');
        return {
          id: values[0],
          act: values[1],
          organizationId: values[2],
          userAccountId: values[3],
          state: JSON.parse(state) as PostgresJsonValue,
        };
      });
    expect(entry?.id).toMatch(/^sj_/);
    expect(entry).toMatchObject({
      act: 'user.erasure_started',
      organizationId: null,
      userAccountId: USER_ID,
      state: {},
    });
  });

  it('writes nothing when another first start owns the new workflow', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [],
      undefined,
      [{ operation_id: 'uae_other' }],
      undefined,
      undefined,
    ];

    await repositoryOver(prisma).beginWorkflow(USER_ID);

    expect(securityJournalWrites(prisma)).toHaveLength(0);
  });

  it('writes user.erasure_started when an abandoned workflow restarts', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [{ status: 'abandoned' }],
      undefined,
      [{ operation_id: 'uae_01J00000000000000000000000' }],
      undefined,
      undefined,
    ];

    await repositoryOver(prisma).beginWorkflow(USER_ID);

    expect(securityJournalWrites(prisma)).toEqual([
      expect.objectContaining({
        act: 'user.erasure_started',
        organizationId: null,
        userAccountId: USER_ID,
        state: {},
      }),
    ]);
  });

  it('writes nothing when the workflow is already in progress', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [{ status: 'in_progress' }],
      undefined,
      [{ operation_id: 'uae_01J00000000000000000000000' }],
      undefined,
    ];

    await repositoryOver(prisma).beginWorkflow(USER_ID);

    expect(securityJournalWrites(prisma)).toHaveLength(0);
  });

  it('fails starting the workflow when the journal insert fails', async () => {
    const prisma = new ScriptedPrisma();
    prisma.inside = [
      [{ status: 'abandoned' }],
      undefined,
      [{ operation_id: 'uae_existing' }],
      undefined,
      undefined,
    ];

    await expect(
      repositoryOver(prisma, withFailingSecurityJournal(prisma)).beginWorkflow(
        USER_ID,
      ),
    ).rejects.toThrow('journal unavailable');
  });
});
