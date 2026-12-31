import { internalError } from '@/common/errors/app-error';
import { storeUnavailable } from '@/common/errors/upload-errors';
import {
  type PrismaClient,
  type PrismaTransactionClient,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import { SPEAKING_AUDIO_COMPLETION_IDLE_TRANSACTION_TIMEOUT_MS } from '@/modules/speaking/audio/application/speaking-audio-completion-timeouts';
import {
  SPEAKING_AUDIO_ORG_ISSUANCE_WINDOW_MS,
  type SpeakingAudioCeilingDecision,
  type SpeakingAudioOrganizationHolding,
} from '@/modules/speaking/audio/application/speaking-audio-org-ceiling.policy';
import type {
  CompleteSpeakingAudioUploadIntentInput,
  CompleteSpeakingAudioUploadIntentResult,
  SpeakingAudioCleanupCandidate,
  SpeakingAudioUploadLookup,
  SpeakingAudioUploadOwner,
  SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import type {
  SpeakingAudioEnvironment,
  SpeakingAudioUploadIntent,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import { PostgresSpeakingAudioCleanupRepository } from './postgres-speaking-audio-cleanup.repository';

import { PostgresSpeakingAudioPublicationRepository } from './postgres-speaking-audio-publication.repository';
import {
  type SpeakingAudioUploadIntentRow as IntentModel,
  LOCK_INTENT_SQL,
  SpeakingAudioUploadRepositorySupport,
  mapIntent,
  ownerWhere,
} from './postgres-speaking-audio-upload.repository-support';

function intentData(intent: SpeakingAudioUploadIntent) {
  return {
    id: intent.assetId,
    organizationId: intent.organizationId,
    endUserId: intent.endUserId,
    environment: intent.environment,
    objectKey: intent.objectKey,
    contentType: intent.contentType,
    byteSize: intent.byteSize,
    status: 'open',
    createdAt: intent.createdAt,
    expiresAt: intent.expiresAt,
  };
}

function openIntentQuery(
  client: PrismaTransactionClient,
  owner: SpeakingAudioUploadOwner,
  expiresAfter?: Date,
) {
  return client.orm.public.SpeakingAudioUploadIntent.where((f, { fns }) => {
    const ownedOpen = fns.and(
      f.id.eq(owner.assetId),
      f.organizationId.eq(owner.organizationId),
      f.endUserId.eq(owner.endUserId),
      f.environment.eq(owner.environment),
      f.status.eq('open'),
    );
    return expiresAfter === undefined
      ? ownedOpen
      : fns.and(ownedOpen, f.expiresAt.gt(expiresAfter));
  });
}

const SET_COMPLETION_IDLE_TIMEOUT_SQL = `
  SELECT set_config('idle_in_transaction_session_timeout', $1, true)
`;

const ORG_CEILING_LOCK_SQL = `
  WITH locked AS MATERIALIZED (
    SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
  )
  SELECT 1 AS "lockAcquired" FROM locked
`;

/**
 * Intents still open and unexpired, intents created in the issuance window,
 * and the bytes the Organization already stores: completed assets plus what an
 * open intent may still turn into (#374).
 */
const HOLDING_SQL = `
  SELECT
    (SELECT count(*)::int FROM speaking_audio_upload_intents
      WHERE organization_id = $1 AND status = 'open' AND expires_at > $2)
      AS "openIntents",
    (SELECT count(*)::int FROM speaking_audio_upload_intents
      WHERE organization_id = $1 AND created_at > $3)
      AS "issuedInWindow",
    (SELECT coalesce(sum(byte_size), 0)::bigint FROM speaking_audio_assets
      WHERE organization_id = $1)
    + (SELECT coalesce(sum(byte_size), 0)::bigint FROM speaking_audio_upload_intents
      WHERE organization_id = $1 AND status = 'open' AND expires_at > $2)
      AS "storedBytes"
`;

interface HoldingRow {
  readonly openIntents: number;
  readonly issuedInWindow: number;
  readonly storedBytes: bigint | number | string;
}

function organizationCeilingLockKey(organizationId: string): string {
  return `${organizationId}:speaking-audio:intents`;
}

export class PostgresSpeakingAudioUploadRepository
  extends SpeakingAudioUploadRepositorySupport
  implements SpeakingAudioUploadRepositoryPort
{
  private readonly publication: PostgresSpeakingAudioPublicationRepository;
  private readonly cleanup: PostgresSpeakingAudioCleanupRepository;

  constructor(client: PrismaClient) {
    super(client);
    this.publication = new PostgresSpeakingAudioPublicationRepository(client);
    this.cleanup = new PostgresSpeakingAudioCleanupRepository(client);
  }

  async createIntent(intent: SpeakingAudioUploadIntent): Promise<void> {
    await this.transaction(intent.organizationId, async (client) =>
      client.orm.public.SpeakingAudioUploadIntent.create(intentData(intent)),
    );
  }

  async createIntentWithinCeiling(input: {
    readonly intent: SpeakingAudioUploadIntent;
    readonly decide: (
      holding: SpeakingAudioOrganizationHolding,
    ) => SpeakingAudioCeilingDecision;
  }): Promise<SpeakingAudioCeilingDecision> {
    const { intent } = input;
    return this.transaction(intent.organizationId, async (client) => {
      await queryRawRows<{ lockAcquired: number }>(
        client,
        ORG_CEILING_LOCK_SQL,
        [organizationCeilingLockKey(intent.organizationId)],
        { lockAcquired: 'pg/int4@1' },
      );
      const [row] = await queryRawRows<HoldingRow>(
        client,
        HOLDING_SQL,
        [
          intent.organizationId,
          intent.createdAt,
          new Date(
            intent.createdAt.getTime() - SPEAKING_AUDIO_ORG_ISSUANCE_WINDOW_MS,
          ),
        ],
        {
          openIntents: 'pg/int4@1',
          issuedInWindow: 'pg/int4@1',
          storedBytes: 'pg/int8@1',
        },
      );
      const decision = input.decide({
        openIntents: Number(row?.openIntents ?? 0),
        issuedInWindow: Number(row?.issuedInWindow ?? 0),
        storedBytes: Number(row?.storedBytes ?? 0),
      });
      if (decision.kind === 'refused') return decision;

      await client.orm.public.SpeakingAudioUploadIntent.create(
        intentData(intent),
      );
      return decision;
    });
  }

  async findUpload(
    owner: SpeakingAudioUploadOwner,
  ): Promise<SpeakingAudioUploadLookup> {
    return this.transaction(owner.organizationId, async (client) => {
      const intent = mapIntent(
        (await client.orm.public.SpeakingAudioUploadIntent.where(
          ownerWhere(owner),
        ).first()) ?? undefined,
      );
      if (intent !== undefined) {
        return { kind: 'intent', intent } as const;
      }

      const asset = await this.findAsset(client, owner);
      return asset === undefined
        ? ({ kind: 'missing' } as const)
        : ({ kind: 'asset', asset } as const);
    });
  }

  async confirmRefreshableIntent(input: {
    readonly owner: SpeakingAudioUploadOwner;
    readonly now: Date;
  }): Promise<boolean> {
    const matching = await this.transaction(
      input.owner.organizationId,
      async (client) =>
        openIntentQuery(client, input.owner, input.now)
          .aggregate((aggregate) => ({ count: aggregate.count() }))
          .then(({ count }) => count),
    );
    return matching === 1;
  }

  async removeRejectedIntent(owner: SpeakingAudioUploadOwner): Promise<void> {
    await this.transaction(owner.organizationId, async (client) =>
      client.orm.public.SpeakingAudioUploadIntent.where((f, { fns }) =>
        fns.and(
          f.id.eq(owner.assetId),
          f.organizationId.eq(owner.organizationId),
          f.endUserId.eq(owner.endUserId),
          f.environment.eq(owner.environment),
          f.status.eq('rejected'),
        ),
      ).deleteAndCount(),
    );
  }

  async completeIntent(
    input: CompleteSpeakingAudioUploadIntentInput,
  ): Promise<CompleteSpeakingAudioUploadIntentResult> {
    return this.completionTransaction(
      input.owner.organizationId,
      async (client) => {
        await queryRawRows<{ set_config: string }>(
          client,
          SET_COMPLETION_IDLE_TIMEOUT_SQL,
          [String(SPEAKING_AUDIO_COMPLETION_IDLE_TRANSACTION_TIMEOUT_MS)],
          { set_config: 'pg/text@1' },
        );
        // arch-check: fixed parameterized intent-lock SQL is owned by support
        const [intentRow] = await queryRawRows<IntentModel>(
          client,
          LOCK_INTENT_SQL,
          [
            input.owner.assetId,
            input.owner.organizationId,
            input.owner.endUserId,
            input.owner.environment,
          ],
          {
            id: 'pg/text@1',
            organizationId: 'pg/text@1',
            endUserId: 'pg/text@1',
            environment: 'pg/text@1',
            objectKey: 'pg/text@1',
            contentType: 'pg/text@1',
            byteSize: 'pg/int4@1',
            status: 'pg/text@1',
            createdAt: 'pg/timestamptz-date@1',
            expiresAt: 'pg/timestamptz-date@1',
          },
        );

        if (intentRow === undefined) {
          const asset = await this.findAsset(client, input.owner);
          return asset === undefined
            ? { kind: 'missing' }
            : { kind: 'already_completed', asset };
        }

        const intent = mapIntent(intentRow);
        if (
          intent?.status !== 'open' ||
          intent.expiresAt.getTime() <= input.now().getTime()
        ) {
          return { kind: 'missing' };
        }
        const prepared = await input.prepare(intent);
        if (prepared.kind === 'released') {
          return { kind: 'released' };
        }
        if (prepared.kind === 'refused') {
          const rejected = await openIntentQuery(
            client,
            input.owner,
            input.now(),
          ).updateAndCount({ status: 'rejected' });
          return rejected === 1
            ? { kind: 'refused', refusal: prepared.refusal }
            : { kind: 'missing' };
        }
        if (intent.expiresAt.getTime() <= input.now().getTime()) {
          return { kind: 'missing' };
        }
        const { asset } = prepared;
        if (
          asset.assetId !== intent.assetId ||
          asset.organizationId !== intent.organizationId ||
          asset.endUserId !== intent.endUserId ||
          asset.environment !== intent.environment ||
          asset.objectKey !== intent.objectKey ||
          asset.contentType !== intent.contentType ||
          asset.byteSize !== intent.byteSize
        ) {
          throw storeUnavailable(
            'INTERNAL_ERROR',
            'Speaking Audio store is unavailable',
            false,
            internalError('Speaking Audio intent changed'),
          );
        }

        await client.orm.public.SpeakingAudioAsset.create({
          id: asset.assetId,
          organizationId: asset.organizationId,
          endUserId: asset.endUserId,
          environment: asset.environment,
          objectKey: asset.objectKey,
          contentType: asset.contentType,
          byteSize: asset.byteSize,
          acceptedAt: asset.acceptedAt,
          retentionExpiresAt: asset.retentionExpiresAt,
        });
        const removed = await openIntentQuery(
          client,
          input.owner,
        ).deleteAndCount();
        if (removed !== 1) {
          throw storeUnavailable(
            'INTERNAL_ERROR',
            'Speaking Audio store is unavailable',
            false,
            internalError('Speaking Audio intent changed'),
          );
        }
        return { kind: 'created', asset };
      },
    );
  }

  async beginPublication(input: {
    readonly owner: SpeakingAudioUploadOwner;
    readonly now: Date;
    readonly reservationTtlMs: number;
  }): ReturnType<
    PostgresSpeakingAudioPublicationRepository['beginPublication']
  > {
    return this.publication.beginPublication(input);
  }

  async finalizePublication(input: {
    readonly owner: SpeakingAudioUploadOwner;
    readonly reservationId: string;
    readonly acceptedAt: Date;
    readonly retentionExpiresAt: Date;
  }): ReturnType<
    PostgresSpeakingAudioPublicationRepository['finalizePublication']
  > {
    return this.publication.finalizePublication(input);
  }

  async releasePublication(input: {
    readonly owner: SpeakingAudioUploadOwner;
    readonly reservationId: string;
  }): Promise<void> {
    return this.publication.releasePublication(input);
  }

  async claimRefusal(
    owner: SpeakingAudioUploadOwner,
    reservationId?: string,
  ): Promise<boolean> {
    return this.publication.claimRefusal(owner, reservationId);
  }

  async listDurableCleanupCandidates(input: {
    readonly expiredBefore: Date;
    readonly retentionExpiredBefore: Date;
    readonly limit: number;
    readonly after?: { readonly createdAt: Date; readonly assetId: string };
  }): Promise<readonly SpeakingAudioCleanupCandidate[]> {
    return this.cleanup.listDurableCleanupCandidates(input);
  }

  async claimDurableCleanupCandidate(input: {
    readonly candidate: SpeakingAudioCleanupCandidate;
    readonly orphanBefore: Date;
    readonly claimId: string;
    readonly leaseMs: number;
  }): Promise<boolean> {
    return this.cleanup.claimDurableCleanupCandidate(input);
  }

  async removeDurableCleanupCandidate(input: {
    readonly candidate: SpeakingAudioCleanupCandidate;
    readonly expiredBefore: Date;
    readonly claimId: string;
  }): Promise<boolean> {
    return this.cleanup.removeDurableCleanupCandidate(input);
  }

  async stagingCleanupCandidates(input: {
    readonly limit: number;
  }): ReturnType<
    PostgresSpeakingAudioCleanupRepository['stagingCleanupCandidates']
  > {
    return this.cleanup.stagingCleanupCandidates(input);
  }

  async stagingCleanupDone(input: {
    readonly assetId: string;
    readonly organizationId: string;
    readonly environment: SpeakingAudioEnvironment;
  }): ReturnType<PostgresSpeakingAudioCleanupRepository['stagingCleanupDone']> {
    return this.cleanup.stagingCleanupDone(input);
  }

  async markStagingCleanupPending(input: {
    readonly assetId: string;
    readonly organizationId: string;
    readonly environment: SpeakingAudioEnvironment;
  }): Promise<void> {
    return this.cleanup.markStagingCleanupPending(input);
  }
}
