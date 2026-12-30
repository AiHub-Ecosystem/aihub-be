import { internalError } from '@/common/errors/app-error';

import { CONTROL_PLANE_TRANSACTION_OPTIONS } from '@/modules/persistence/public/prisma-transaction-options';
import { runGuardedTransaction } from './prisma-raw';
import type { PrismaClient, PrismaTransactionClient } from './prisma-runtime';

// oxlint-disable typescript/promise-function-async -- the empty-Organization
// guard throws synchronously, and callers and specs rely on that.

/**
 * The one transaction seam for Organization-owned persistence (#785, ADR-0109).
 *
 * Request-serving code never decides which tenant a query sees from a global,
 * from the connection, or from the database session: it passes the Organization
 * explicitly and this helper opens the transaction that carries it. Query
 * predicates stay in the repositories; the session setting is a backstop for
 * the RLS slice that follows, not a replacement for those predicates.
 *
 * Callers choose the client (write or read) at the module boundary. Cross-tenant
 * work - migrations, sweeps, Operator commands - never calls this helper.
 */
const ORGANIZATION_SETTING = 'aihub.organization_id';

export type OrganizationTransactionClient = PrismaTransactionClient;

class OrganizationTransactionExpiredError extends Error {
  constructor() {
    super('Organization transaction is no longer active');
    this.name = 'OrganizationTransactionExpiredError';
  }
}

export function organizationTransaction<T>(
  client: PrismaClient,
  organizationId: string,
  callback: (transaction: OrganizationTransactionClient) => Promise<T>,
  options: {
    readonly timeout: number;
  } = CONTROL_PLANE_TRANSACTION_OPTIONS,
): Promise<T> {
  if (organizationId.trim().length === 0) {
    throw internalError(
      'Organization identity is required for a scoped transaction',
    );
  }

  return client.transaction(
    (transaction) =>
      runGuardedTransaction(
        transaction,
        async (guarded) => {
          await guarded.query(
            guarded.raw
              .sql`SELECT set_config(${ORGANIZATION_SETTING}, ${organizationId}, true)`
              .returnsRow({ set_config: 'pg/text@1' })
              .build(),
          );
          return callback(guarded);
        },
        { expired: () => new OrganizationTransactionExpiredError() },
      ),
    { timeout: options.timeout },
  );
}
