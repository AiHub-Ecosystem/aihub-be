import { randomUUID } from 'node:crypto';

import type { PrismaClient } from '@prisma-client/client';

import type {
  OperationEnvironment,
  OperationSuspensionOperatorPort,
  OperationSuspensionPort,
  OperationSuspensionSnapshot,
  SetOperationSuspensionInput,
  SetOperationSuspensionResult,
} from '@/modules/gateway/admission/application/operation-suspension.port';

const ADVISORY_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtext($1))';

export class PostgresOperationSuspension
  implements OperationSuspensionPort, OperationSuspensionOperatorPort
{
  constructor(private readonly prisma: PrismaClient) {}

  async isSuspended(
    operation: Parameters<OperationSuspensionPort['isSuspended']>[0],
    environment: OperationEnvironment,
  ): Promise<boolean> {
    return (await this.getSnapshot(operation, environment)).suspended;
  }

  async getSnapshot(
    operation: Parameters<OperationSuspensionPort['isSuspended']>[0],
    environment: OperationEnvironment,
  ): Promise<OperationSuspensionSnapshot> {
    const row = await this.prisma.operationSuspension.findUnique({
      where: { operation_environment: { operation, environment } },
      select: { suspended: true, revision: true },
    });
    return {
      suspended: row?.suspended ?? false,
      revision: row?.revision ?? 0n,
    };
  }

  async setSuspension(
    input: SetOperationSuspensionInput,
  ): Promise<SetOperationSuspensionResult> {
    return this.prisma.$transaction(async (transaction) => {
      const actor = await transaction.userAccount.findUnique({
        where: { username: input.actorUsername },
        select: { id: true, status: true },
      });
      if (actor === null || actor.status !== 'active') {
        return { kind: 'actor_invalid' };
      }

      const environments = [...input.environments].sort();
      const snapshots: {
        environment: OperationEnvironment;
        snapshot: OperationSuspensionSnapshot;
      }[] = [];
      let changed = false;

      for (const environment of environments) {
        await transaction.$queryRawUnsafe(
          ADVISORY_LOCK_SQL,
          `${input.operation}:${environment}`,
        );
        const previous = await transaction.operationSuspension.findUnique({
          where: {
            operation_environment: {
              operation: input.operation,
              environment,
            },
          },
          select: { suspended: true, revision: true },
        });
        const previousState = previous?.suspended ?? false;
        const revision = previous?.revision ?? 0n;

        if (previousState !== input.suspended) {
          const nextRevision = revision + 1n;
          await transaction.operationSuspension.upsert({
            where: {
              operation_environment: {
                operation: input.operation,
                environment,
              },
            },
            create: {
              operation: input.operation,
              environment,
              suspended: input.suspended,
              revision: nextRevision,
              updatedAt: input.occurredAt,
            },
            update: {
              suspended: input.suspended,
              revision: nextRevision,
              updatedAt: input.occurredAt,
            },
          });
          await transaction.operationSuspensionAudit.create({
            data: {
              id: randomUUID(),
              operation: input.operation,
              environment,
              previousState: previousState ? 'suspended' : 'enabled',
              newState: input.suspended ? 'suspended' : 'enabled',
              reason: input.reason,
              actorUserAccountId: actor.id,
              actorSource: 'self_declared_operator',
              requestId: input.requestId,
              occurredAt: input.occurredAt,
            },
          });
          snapshots.push({
            environment,
            snapshot: { suspended: input.suspended, revision: nextRevision },
          });
          changed = true;
        } else {
          snapshots.push({
            environment,
            snapshot: { suspended: previousState, revision },
          });
        }
      }

      return { kind: changed ? 'changed' : 'unchanged', snapshots };
    });
  }
}
