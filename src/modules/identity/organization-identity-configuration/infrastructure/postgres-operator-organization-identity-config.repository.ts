import { isRecord } from '@/common/is-record';
import type {
  DisableOrganizationIdentityConfigForOperatorInput,
  DisableOrganizationIdentityConfigForOperatorResult,
  OrganizationIdentityConfigOperatorPort,
  SetOrganizationIdentityConfigForOperatorInput,
  SetOrganizationIdentityConfigForOperatorResult,
} from '@/modules/identity/organization-identity-configuration/application/operator-organization-identity-config.port';
import type { StoredOrganizationIdentityConfig } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import { findActiveAccountId } from '@/modules/identity/shared/infrastructure/active-account';
import { invalidIdentityData } from '@/modules/identity/shared/infrastructure/identity-row';
import { auditStamp } from '@/modules/identity/shared/infrastructure/organization-audit-event.store';
import {
  type IdentityRepositoryClient,
  identityRows,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import type { PrismaTransactionClient } from '@/modules/persistence/persistence.module';
import { STORED_IDENTITY_CONFIG_ROW_CODECS } from './postgres-organization-identity-config-mapping';
import {
  PostgresOrganizationIdentityConfigRepository,
  STORED_CONFIG_COLUMNS_SQL,
  rethrowIdentityConfigWriteFailure,
  saveIdentityConfigChange,
  storedIdentityConfigFromRow,
} from './postgres-organization-identity-config.repository';

export class PostgresOperatorOrganizationIdentityConfigRepository
  implements OrganizationIdentityConfigOperatorPort
{
  private readonly configs: PostgresOrganizationIdentityConfigRepository;

  constructor(
    private readonly client: IdentityRepositoryClient & {
      close(): Promise<void>;
    },
  ) {
    this.configs = new PostgresOrganizationIdentityConfigRepository(client);
  }

  async findByOrganizationId(
    organizationId: string,
  ): Promise<StoredOrganizationIdentityConfig | null> {
    return this.configs.findByOrganizationId(organizationId);
  }

  async setForOperator(
    input: SetOrganizationIdentityConfigForOperatorInput,
  ): Promise<SetOrganizationIdentityConfigForOperatorResult> {
    return this.write(input, async (transaction, stamp) =>
      saveIdentityConfigChange(transaction, input, stamp),
    );
  }

  async disableForOperator(
    input: DisableOrganizationIdentityConfigForOperatorInput,
  ): Promise<DisableOrganizationIdentityConfigForOperatorResult> {
    const result = await this.write(input, async (transaction, stamp) => {
      const current = (
        await identityRows(
          transaction,
          `SELECT ${STORED_CONFIG_COLUMNS_SQL}
           FROM organization_identity_configs
           WHERE organization_id = $1 FOR UPDATE`,
          [input.organizationId],
          STORED_IDENTITY_CONFIG_ROW_CODECS,
        )
      )[0];
      if (current === undefined) {
        return { kind: 'config_not_found' as const };
      }
      const existing = storedIdentityConfigFromRow(current);
      if (existing === undefined) {
        throw invalidIdentityData();
      }
      const saved = await saveIdentityConfigChange(
        transaction,
        {
          ...existing,
          ...input,
          sourceKind: existing.jwksUrl === null ? 'inline' : 'url',
          keyThumbprints: [],
          status: 'disabled',
        },
        stamp,
        false,
      );
      if (saved.kind === 'precondition_failed') return saved;
      return {
        kind:
          saved.kind === 'saved'
            ? ('disabled' as const)
            : ('already_disabled' as const),
        config: saved.config,
      };
    });
    return result.kind === 'organization_not_found'
      ? { kind: 'config_not_found' }
      : result;
  }

  async close(): Promise<void> {
    return this.client.close();
  }

  private async write<Result>(
    input: DisableOrganizationIdentityConfigForOperatorInput,
    save: (
      transaction: PrismaTransactionClient,
      stamp: ReturnType<typeof auditStamp>,
    ) => Promise<Result>,
  ): Promise<
    Result | { kind: 'actor_invalid' } | { kind: 'organization_not_found' }
  > {
    try {
      return await identityTransaction(
        this.client,
        input.organizationId,
        async (transaction) => {
          const actorId = await findActiveAccountId(
            transaction,
            input.actorUsername,
          );
          if (actorId === undefined) return { kind: 'actor_invalid' as const };
          const organization = (
            await identityRows(
              transaction,
              'SELECT id FROM organizations WHERE id = $1 FOR UPDATE',
              [input.organizationId],
              { id: 'pg/text@1' },
            )
          )[0];
          if (!isRecord(organization))
            return { kind: 'organization_not_found' as const };
          return save(
            transaction,
            auditStamp(
              {
                context: { requestId: input.requestId },
                organizationId: input.organizationId,
              },
              actorId,
              input.occurredAt,
              'self_declared_operator',
            ),
          );
        },
      );
    } catch (error) {
      return rethrowIdentityConfigWriteFailure(error);
    }
  }
}
