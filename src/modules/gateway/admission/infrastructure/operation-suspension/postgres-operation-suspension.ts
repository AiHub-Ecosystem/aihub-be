import { randomUUID } from 'node:crypto';

import {
  type PrismaClient,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import type {
  OperationEnvironment,
  OperationSuspensionOperatorPort,
  OperationSuspensionPort,
  OperationSuspensionSnapshot,
  SetOperationSuspensionInput,
  SetOperationSuspensionResult,
} from '@/modules/gateway/admission/application/operation-suspension.port';

const ADVISORY_LOCK_SQL = `
  WITH locked AS MATERIALIZED (
    SELECT pg_advisory_xact_lock(hashtext($1))
  )
  SELECT 1 AS lock_acquired FROM locked
`;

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
    const row = await this.prisma.orm.public.OperationSuspension.where({
      operation,
      environment,
    })
      .select('suspended', 'revision')
      .first();
    return {
      suspended: row?.suspended ?? false,
      revision: row?.revision ?? 0n,
    };
  }

  async setSuspension(
    input: SetOperationSuspensionInput,
  ): Promise<SetOperationSuspensionResult> {
    return this.prisma.transaction(async (transaction) => {
      const actor = await transaction.orm.public.UserAccount.where({
        username: input.actorUsername,
      })
        .select('id', 'status')
        .first();
      if (actor?.status !== 'active') {
        return { kind: 'actor_invalid' };
      }

      const environments = [...input.environments].sort();
      const snapshots: {
        environment: OperationEnvironment;
        snapshot: OperationSuspensionSnapshot;
      }[] = [];
      let changed = false;

      for (const environment of environments) {
        await queryRawRows<{ lock_acquired: number }>(
          transaction,
          ADVISORY_LOCK_SQL,
          [`${input.operation}:${environment}`],
          { lock_acquired: 'pg/int4@1' },
        );
        const previous = await transaction.orm.public.OperationSuspension.where(
          { operation: input.operation, environment },
        )
          .select('suspended', 'revision')
          .first();
        const previousState = previous?.suspended ?? false;
        const revision = previous?.revision ?? 0n;

        if (previousState !== input.suspended) {
          const nextRevision = revision + 1n;
          await transaction.orm.public.OperationSuspension.upsert({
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
            conflictOn: ['operation', 'environment'],
          });
          await transaction.orm.public.OperationSuspensionAudit.create({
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
