import { AppError } from '@/common/errors/app-error';
import type {
  OrganizationStatusPort,
  SetOrganizationStatusInput,
  SetOrganizationStatusResult,
} from '@/modules/identity/organizations/application/organization-status.port';
import {
  type PrismaTransactionClient,
  recordSecurityJournalEntry,
} from '@/modules/persistence/persistence.module';

import { isRecord } from '@/common/is-record';
import { findActiveAccountId } from '@/modules/identity/shared/infrastructure/active-account';
import {
  identityStoreUnavailable,
  invalidIdentityData,
  organizationStatusValue,
  stringValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import {
  auditStamp,
  recordOrganizationAuditEvent,
} from '@/modules/identity/shared/infrastructure/organization-audit-event.store';
import { organizationKeyHashes } from '@/modules/identity/shared/infrastructure/organization-key-hashes';
import {
  type IdentityRepositoryClient,
  identityRows,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

const LOCK_ORGANIZATION_SQL = `
  SELECT name, status
  FROM organizations
  WHERE id = $1
  FOR UPDATE
`;

export async function applyOrganizationStatusInTransaction(
  transaction: PrismaTransactionClient,
  input: {
    readonly organizationId: string;
    readonly name: string;
    readonly currentStatus: 'active' | 'suspended';
    readonly actorUserAccountId: string;
    readonly status: 'active' | 'suspended';
    readonly requestId: string;
    readonly occurredAt: Date;
    readonly journalStamp?: {
      readonly entryId: string;
      readonly recordedAt: string;
    };
  },
): Promise<'changed' | 'unchanged'> {
  // A repeat of the applied status is a delivery, not an act.
  if (input.currentStatus === input.status) return 'unchanged';
  await transaction.orm.public.Organization.where({
    id: input.organizationId,
  }).updateFirst({ status: input.status });
  await recordOrganizationAuditEvent(
    transaction,
    auditStamp(
      {
        context: { requestId: input.requestId },
        organizationId: input.organizationId,
      },
      input.actorUserAccountId,
      input.occurredAt,
      'self_declared_operator',
      input.journalStamp,
    ),
    {
      action:
        input.status === 'suspended'
          ? 'organization.suspended'
          : 'organization.restored',
      organizationId: input.organizationId,
      name: input.name,
    },
  );
  await recordSecurityJournalEntry(transaction, {
    act:
      input.status === 'suspended'
        ? 'organization.suspended'
        : 'organization.restored',
    organizationId: input.organizationId,
    state: {},
  });
  return 'changed';
}

export async function replayOrganizationStatus(
  transaction: PrismaTransactionClient,
  input: {
    readonly organizationId: string;
    readonly actorUserAccountId: string;
    readonly entryId: string;
    readonly recordedAt: string;
  },
): Promise<'absent' | 'unchanged' | 'changed'> {
  const rows = await identityRows(
    transaction,
    LOCK_ORGANIZATION_SQL,
    [input.organizationId],
    {
      name: 'pg/text@1',
      status: 'pg/text@1',
    },
  );
  const organization = rows[0];
  if (!isRecord(organization)) return 'absent';
  const name = stringValue(organization, 'name');
  const currentStatus = organizationStatusValue(organization, 'status');
  if (name === undefined || currentStatus === undefined)
    throw invalidIdentityData();
  return await applyOrganizationStatusInTransaction(transaction, {
    organizationId: input.organizationId,
    name,
    currentStatus,
    actorUserAccountId: input.actorUserAccountId,
    status: 'suspended',
    requestId: `restore_${input.entryId}`,
    occurredAt: new Date(),
    journalStamp: { entryId: input.entryId, recordedAt: input.recordedAt },
  });
}

/**
 * The operator's side of suspension (ADR-0044). The status and its audit event
 * commit together; the cache purge is the caller's, after commit, so a Redis
 * failure can never undo a recorded act.
 */
export class PostgresOrganizationStatusRepository
  implements OrganizationStatusPort
{
  constructor(
    private readonly client: IdentityRepositoryClient,
    private readonly closeClient: () => Promise<void>,
  ) {}

  async setOrganizationStatus(
    input: SetOrganizationStatusInput,
  ): Promise<SetOrganizationStatusResult> {
    try {
      return await this.transact(input);
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw identityStoreUnavailable(error);
    }
  }

  private async transact(
    input: SetOrganizationStatusInput,
  ): Promise<SetOrganizationStatusResult> {
    return identityTransaction(
      this.client,
      input.organizationId,
      async (transaction) => {
        const actorId = await findActiveAccountId(
          transaction,
          input.actorUsername,
        );
        if (actorId === undefined) {
          return { kind: 'actor_invalid' as const };
        }

        const organizationRows = await identityRows(
          transaction,
          LOCK_ORGANIZATION_SQL,
          [input.organizationId],
          {
            name: 'pg/text@1',
            status: 'pg/text@1',
          },
        );
        const organization = organizationRows[0];
        if (!isRecord(organization)) {
          return { kind: 'organization_not_found' as const };
        }
        const name = stringValue(organization, 'name');
        const status = organizationStatusValue(organization, 'status');
        if (name === undefined || status === undefined) {
          throw invalidIdentityData();
        }

        const keyHashes = await organizationKeyHashes(
          transaction,
          input.organizationId,
        );

        const result = await applyOrganizationStatusInTransaction(transaction, {
          organizationId: input.organizationId,
          name,
          currentStatus: status,
          actorUserAccountId: actorId,
          status: input.status,
          requestId: input.requestId,
          occurredAt: input.occurredAt,
        });
        return { kind: result, keyHashes };
      },
    );
  }

  async isActive(organizationId: string): Promise<boolean> {
    return identityTransaction(this.client, organizationId, async (tx) => {
      const found = await tx.orm.public.Organization.where({
        id: organizationId,
        status: 'active',
      })
        .select('id')
        .first();
      return found !== null;
    });
  }

  async close(): Promise<void> {
    await this.closeClient();
  }
}
