import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import type { SetOperationSuspensionInput } from '@/modules/gateway/admission/application/operation-suspension.port';
import { prismaFromLegacyUnsafe } from '@/modules/persistence/testing/query-fake-client';
import { PostgresOperationSuspension } from './postgres-operation-suspension';

type AuditDataValue = string | number | bigint | boolean | Date | null;

interface AuditRecord {
  readonly id: string;
  readonly operation: string;
  readonly environment: AihubEnvironment;
  readonly previousState: 'enabled' | 'suspended';
  readonly newState: 'enabled' | 'suspended';
  readonly reason: string;
  readonly actorUserAccountId: string;
  readonly actorSource: 'self_declared_operator';
  readonly requestId: string;
  readonly occurredAt: Date;
}

function harness(
  actor: { id: string; status: string } | null = {
    id: 'usr_operator',
    status: 'active',
  },
) {
  const states = new Map<string, { suspended: boolean; revision: bigint }>();
  const audits: AuditRecord[] = [];
  const key = (operation: string, environment: AihubEnvironment) =>
    `${operation}:${environment}`;
  const operationSuspension = {
    findUnique: jest.fn(
      async ({
        where,
      }: {
        where: {
          operation_environment: {
            operation: string;
            environment: AihubEnvironment;
          };
        };
      }) =>
        states.get(
          key(
            where.operation_environment.operation,
            where.operation_environment.environment,
          ),
        ) ?? null,
    ),
    upsert: jest.fn(
      async ({
        where,
        create,
        update,
      }: {
        where: {
          operation_environment: {
            operation: string;
            environment: AihubEnvironment;
          };
        };
        create: { suspended: boolean; revision: bigint };
        update: { suspended: boolean; revision: bigint };
      }) => {
        const id = key(
          where.operation_environment.operation,
          where.operation_environment.environment,
        );
        const next = states.has(id) ? update : create;
        states.set(id, next);
        return next;
      },
    ),
  };
  const transaction = {
    userAccount: { findUnique: jest.fn(async () => actor) },
    operationSuspension,
    operationSuspensionAudit: {
      create: jest.fn(async ({ data }: { data: AuditRecord }) => {
        audits.push(data);
      }),
    },
    $queryRawUnsafe: jest.fn(
      async (_text: string, ..._values: AuditDataValue[]) => [],
    ),
  };
  const transactionSpy = jest.fn(
    async <T>(callback: (tx: object) => Promise<T>) => callback(transaction),
  );
  const prisma = prismaFromLegacyUnsafe({
    operationSuspension,
    transaction: transactionSpy,
  });
  return {
    repository: new PostgresOperationSuspension(prisma),
    states,
    audits,
    transaction,
    transactionSpy,
    key,
    prisma,
  };
}

const mutation: SetOperationSuspensionInput = {
  operation: 'writing.v2.micro-exercises.grade',
  environments: ['production', 'sandbox'],
  suspended: true,
  reason: 'Provider incident',
  actorUsername: 'aihub-ops-alice',
  requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
  occurredAt: new Date('2026-12-02T10:00:00.000Z'),
};

describe('PostgresOperationSuspension', () => {
  it('updates both environments and appends matching audits in one transaction', async () => {
    const subject = harness();

    await expect(
      subject.repository.setSuspension(mutation),
    ).resolves.toMatchObject({
      kind: 'changed',
      snapshots: [
        {
          environment: 'production',
          snapshot: { suspended: true, revision: 1n },
        },
        { environment: 'sandbox', snapshot: { suspended: true, revision: 1n } },
      ],
    });

    expect(subject.transactionSpy).toHaveBeenCalledTimes(1);
    expect(subject.audits).toHaveLength(2);
    expect(subject.audits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          previousState: 'enabled',
          newState: 'suspended',
          reason: 'Provider incident',
          actorUserAccountId: 'usr_operator',
          actorSource: 'self_declared_operator',
          requestId: mutation.requestId,
        }),
      ]),
    );

    await expect(
      subject.repository.setSuspension(mutation),
    ).resolves.toMatchObject({
      kind: 'unchanged',
    });
    expect(subject.audits).toHaveLength(2);
  });

  it('fails to mutate state when the actor is not active', async () => {
    const subject = harness({ id: 'usr_operator', status: 'disabled' });

    await expect(subject.repository.setSuspension(mutation)).resolves.toEqual({
      kind: 'actor_invalid',
    });
    expect(subject.states.size).toBe(0);
    expect(subject.audits).toHaveLength(0);
  });

  it('treats a missing state row as enabled', async () => {
    const subject = harness();

    await expect(
      subject.repository.getSnapshot(
        'writing.v2.micro-exercises.grade',
        'sandbox',
      ),
    ).resolves.toEqual({ suspended: false, revision: 0n });
  });
});
