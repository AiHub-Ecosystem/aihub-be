import { internalError } from '@/common/errors/app-error';
import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import { isRecord } from '@/common/is-record';
import {
  AIHUB_ENVIRONMENT,
  isAihubEnvironment,
} from '@/common/request-context/aihub-environment';
import type { OrganizationManagerWriteAuthorityPort } from '@/modules/identity/membership/public/organization-admission';
import type {
  OrganizationAuditRecorderPort,
  OrganizationAuditStampInput,
} from '@/modules/identity/public/organization-audit';
import {
  type OrganizationTransactionClient,
  type PrismaClient,
  executeRaw,
  organizationTransaction,
  queryRawRows,
  recordSecurityJournalEntry,
} from '@/modules/persistence/persistence.module';

import type {
  WritingEmbedConfig,
  WritingEmbedConfigRepositoryPort,
  WritingEmbedOriginMutationInput,
} from '@/modules/writing/grading/application/writing-embed-config.port';
import { WRITING_EMBED_ORIGIN_LIMIT } from '@/modules/writing/grading/domain/writing-embed-config';

type EmbedConfigRow = {
  embedId: string;
  organizationId: string;
  environment: string;
  origins: readonly (string | null)[];
};

function toConfig(row: EmbedConfigRow): WritingEmbedConfig {
  if (!isAihubEnvironment(row.environment)) {
    throw internalError('stored writing embed config environment is invalid');
  }
  const origins: string[] = [];
  for (const origin of row.origins) {
    if (typeof origin !== 'string') {
      throw internalError('stored writing embed config origin is invalid');
    }
    origins.push(origin);
  }
  return {
    embedId: row.embedId,
    organizationId: row.organizationId,
    environment:
      row.environment === AIHUB_ENVIRONMENT.sandbox ? 'sandbox' : 'production',
    origins,
  };
}

export async function removeWritingEmbedOriginInTransaction(
  transaction: OrganizationTransactionClient,
  auditRecorder: OrganizationAuditRecorderPort,
  stamp: OrganizationAuditStampInput,
  input: Pick<
    WritingEmbedOriginMutationInput,
    'organizationId' | 'environment' | 'origin'
  >,
  config: WritingEmbedConfig | undefined,
): Promise<
  Awaited<ReturnType<WritingEmbedConfigRepositoryPort['removeOrigin']>>
> {
  if (config === undefined) return { kind: 'config_not_found' };
  if (!config.origins.includes(input.origin))
    return { kind: 'not_present', config };
  const origins = config.origins.filter((origin) => origin !== input.origin);
  await executeRaw(
    transaction,
    'UPDATE writing_embed_configs SET origins = $4::text[], updated_at = now() WHERE embed_id = $1 AND environment = $2 AND organization_id = $3',
    [config.embedId, input.environment, input.organizationId, origins],
  );
  const saved = { ...config, origins };
  await auditRecorder.record(transaction, stamp, {
    action: 'organization.writing_embed_origin_removed',
    organizationId: input.organizationId,
    embedId: saved.embedId,
    environment: input.environment,
    origin: input.origin,
  });
  await recordSecurityJournalEntry(transaction, {
    act: 'writing_embed_origin.removed',
    organizationId: input.organizationId,
    state: {
      embedId: saved.embedId,
      environment: input.environment,
      origin: input.origin,
    },
  });
  return { kind: 'removed', config: saved };
}

export async function replayWritingEmbedOriginRemovalInTransaction(
  transaction: OrganizationTransactionClient,
  auditRecorder: OrganizationAuditRecorderPort,
  input: {
    readonly organizationId: string;
    readonly embedId: string;
    readonly environment: WritingEmbedConfig['environment'];
    readonly origin: string;
    readonly actorUserAccountId: string;
    readonly entryId: string;
    readonly recordedAt: string;
  },
): Promise<'absent' | 'subject_mismatch' | 'already_satisfied' | 'applied'> {
  const organization = await queryRawRows(
    transaction,
    'SELECT id FROM organizations WHERE id = $1 FOR UPDATE',
    [input.organizationId],
    { id: 'pg/text@1' },
  );
  if (!isRecord(organization[0])) return 'absent';
  const row = await transaction.orm.public.WritingEmbedConfig.where({
    organizationId: input.organizationId,
    environment: input.environment,
  }).first();
  if (row === null) return 'absent';
  const config = toConfig(row);
  if (config.embedId !== input.embedId) return 'subject_mismatch';
  const stamp = auditRecorder.stamp(
    {
      context: { requestId: `restore_${input.entryId}` },
      organizationId: input.organizationId,
    },
    input.actorUserAccountId,
    new Date(),
    'self_declared_operator',
    { entryId: input.entryId, recordedAt: input.recordedAt },
  );
  const result = await removeWritingEmbedOriginInTransaction(
    transaction,
    auditRecorder,
    stamp,
    input,
    config,
  );
  return result.kind === 'removed' ? 'applied' : 'already_satisfied';
}

const nextEmbedId = prefixedIdGenerator('emb_');

type ClosableClient = PrismaClient & {
  readonly close?: () => Promise<void>;
};

/**
 * Control-plane storage for embed origin configurations (#2412). Writes run
 * in the Organization transaction with the audit event in the same commit;
 * reads go through the read client so a Sandbox process reads the Production
 * control plane (ADR-0254 decision 19). The port is also the serving read
 * seam; the app-lifetime instance is never closed, the CLI closes its own.
 */
export class PostgresWritingEmbedConfigRepository
  implements WritingEmbedConfigRepositoryPort
{
  constructor(
    private readonly client: ClosableClient,
    private readonly readClient: PrismaClient,
    private readonly auditRecorder: OrganizationAuditRecorderPort,
    private readonly managerAuthority: OrganizationManagerWriteAuthorityPort = {
      isActiveManager: async () => false,
    },
  ) {}

  async addOrigin(
    input: WritingEmbedOriginMutationInput,
  ): Promise<
    Awaited<ReturnType<WritingEmbedConfigRepositoryPort['addOrigin']>>
  > {
    return this.write(input, async (transaction, stamp, config) => {
      if (config !== undefined) {
        if (config.origins.includes(input.origin)) {
          return { kind: 'already_present' as const, config };
        }
        if (config.origins.length >= WRITING_EMBED_ORIGIN_LIMIT) {
          return { kind: 'limit_exceeded' as const };
        }
      }
      const origins =
        config === undefined
          ? [input.origin]
          : [...config.origins, input.origin];
      const embedId = config?.embedId ?? nextEmbedId(input.occurredAt);
      await executeRaw(
        transaction,
        `INSERT INTO writing_embed_configs (
           embed_id, organization_id, environment, origins, created_at, updated_at
         ) VALUES ($1, $2, $3, $4::text[], now(), now())
         ON CONFLICT (organization_id, environment) DO UPDATE
           SET origins = EXCLUDED.origins, updated_at = now()`,
        [embedId, input.organizationId, input.environment, origins],
      );
      const saved: WritingEmbedConfig =
        config === undefined
          ? {
              embedId,
              organizationId: input.organizationId,
              environment: input.environment,
              origins,
            }
          : { ...config, origins };
      await this.auditRecorder.record(transaction, stamp, {
        action: 'organization.writing_embed_origin_added',
        organizationId: input.organizationId,
        embedId: saved.embedId,
        environment: input.environment,
        origin: input.origin,
      });
      await recordSecurityJournalEntry(transaction, {
        act: 'writing_embed_origin.added',
        organizationId: input.organizationId,
        state: {
          embedId: saved.embedId,
          environment: input.environment,
          origin: input.origin,
        },
      });
      return { kind: 'added' as const, config: saved };
    });
  }

  async removeOrigin(
    input: WritingEmbedOriginMutationInput,
  ): Promise<
    Awaited<ReturnType<WritingEmbedConfigRepositoryPort['removeOrigin']>>
  > {
    return this.write(
      input,
      async (transaction, stamp, config) =>
        await removeWritingEmbedOriginInTransaction(
          transaction,
          this.auditRecorder,
          stamp,
          input,
          config,
        ),
    );
  }

  async findConfig(
    organizationId: string,
    environment: WritingEmbedEnvironmentPort,
  ): Promise<WritingEmbedConfig | undefined> {
    const row = await this.readClient.orm.public.WritingEmbedConfig.where({
      organizationId,
      environment,
    }).first();
    return row === null ? undefined : toConfig(row);
  }

  async findByEmbedId(
    embedId: string,
  ): Promise<WritingEmbedConfig | undefined> {
    const row = await this.readClient.orm.public.WritingEmbedConfig.where({
      embedId,
    }).first();
    return row === null ? undefined : toConfig(row);
  }

  async close(): Promise<void> {
    // `close` leaves the operator client's pg pool open, and the CLI
    // process then never exits.
    await this.client.close();
  }

  private async write<Result>(
    input: WritingEmbedOriginMutationInput,
    save: (
      transaction: OrganizationTransactionClient,
      stamp: OrganizationAuditStampInput,
      config: WritingEmbedConfig | undefined,
    ) => Promise<Result>,
  ): Promise<
    | Result
    | {
        kind:
          | 'actor_invalid'
          | 'caller_not_authorized'
          | 'organization_not_found';
      }
  > {
    return organizationTransaction(
      this.client,
      input.organizationId,
      async (transaction) => {
        const organizationRows = await queryRawRows(
          transaction,
          'SELECT id, status FROM organizations WHERE id = $1 FOR UPDATE',
          [input.organizationId],
          { id: 'pg/text@1', status: 'pg/text@1' },
        );
        const organization = organizationRows[0];
        if (!isRecord(organization))
          return { kind: 'organization_not_found' as const };

        if (
          input.actorUserId !== undefined &&
          (organization['status'] !== 'active' ||
            !(await this.managerAuthority.isActiveManager(
              transaction,
              input.organizationId,
              input.actorUserId,
            )))
        ) {
          return { kind: 'caller_not_authorized' as const };
        }

        let actorId = input.actorUserId;
        if (actorId === undefined && input.actorUsername !== undefined) {
          actorId = await this.auditRecorder.findActiveAccountId(
            transaction,
            input.actorUsername,
          );
          if (actorId === undefined) return { kind: 'actor_invalid' as const };
        }
        if (actorId === undefined) return { kind: 'actor_invalid' as const };

        const row = await transaction.orm.public.WritingEmbedConfig.where({
          organizationId: input.organizationId,
          environment: input.environment,
        }).first();
        return save(
          transaction,
          this.auditRecorder.stamp(
            {
              context: { requestId: input.requestId },
              organizationId: input.organizationId,
            },
            actorId,
            input.occurredAt,
            input.actorUserId === undefined
              ? 'self_declared_operator'
              : 'authenticated_user',
          ),
          row === null ? undefined : toConfig(row),
        );
      },
    );
  }
}

type WritingEmbedEnvironmentPort = WritingEmbedConfig['environment'];
