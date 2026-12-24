import {
  ScriptedPrisma,
  interceptStatements,
} from '@/modules/persistence/testing/query-fake-client';
import type { PrismaClient } from '@prisma-client/client';

export interface SecurityJournalWrite {
  readonly id: string;
  readonly act: string;
  readonly organizationId: string | null;
  readonly userAccountId: string | null;
  readonly state: unknown;
}

export function securityJournalWrites(
  script:
    | ScriptedPrisma
    | {
        readonly transactionQueries: readonly {
          readonly values: readonly unknown[];
        }[];
      },
): readonly SecurityJournalWrite[] {
  const statements =
    'statements' in script
      ? script.statements
          .filter(({ name }) => name.includes('INSERT INTO security_journal'))
          .map(({ args }) => args)
      : script.transactionQueries
          .filter(
            ({ values }) =>
              typeof values[0] === 'string' && values[0].startsWith('sj_'),
          )
          .map(({ values }) => values);
  return statements.map((args) => {
    const [id, act, organizationId, userAccountId, state] = args as [
      string,
      string,
      string | null,
      string | null,
      string,
    ];
    return {
      id,
      act,
      organizationId,
      userAccountId,
      state: JSON.parse(state) as unknown,
    };
  });
}

/**
 * Wraps a client so its Security journal insert fails before reaching the
 * database or fake.
 */
export function withFailingSecurityJournal(
  script: ScriptedPrisma,
): PrismaClient;
export function withFailingSecurityJournal(client: PrismaClient): PrismaClient;
export function withFailingSecurityJournal(
  scriptOrClient: ScriptedPrisma | PrismaClient,
): PrismaClient {
  const client =
    scriptOrClient instanceof ScriptedPrisma
      ? scriptOrClient.client()
      : scriptOrClient;
  return interceptStatements(client, (statement) => {
    if (
      statement.kind === 'raw' &&
      statement.text.includes('INSERT INTO security_journal')
    ) {
      throw new Error('journal unavailable');
    }
  });
}
