import type { RequestContext } from '@/common/request-context/request-context';
import { UploadSessionVerificationRefusal } from '@/modules/uploads/application/upload-session.errors';
import type { UploadSessionPolicy } from '@/modules/uploads/application/upload-session.policy';
import type {
  UploadSessionGrant,
  UploadSessionRepositoryPort,
  UploadSessionServicePort,
  UploadSessionStoragePort,
} from '@/modules/uploads/application/upload-session.port';
import type {
  UploadSessionVerificationLease,
  UploadSessionVerificationPort,
} from '@/modules/uploads/application/upload-session.verification';
import type {
  PublishedUploadSession,
  UploadSessionEnvironment,
  UploadSessionIntent,
  UploadSessionOwner,
} from '@/modules/uploads/domain/upload-session';

type StoredUploadObject<C extends string, E extends string> = NonNullable<
  Awaited<ReturnType<UploadSessionStoragePort<C, E>['inspectObject']>>
>;

export class UploadSessionService<
  C extends string = string,
  E extends string = UploadSessionEnvironment,
  P extends PublishedUploadSession<C, E> = PublishedUploadSession<C, E>,
> implements UploadSessionServicePort<C, E, P>
{
  constructor(
    private readonly repository: UploadSessionRepositoryPort<C, E, P>,
    private readonly storage: UploadSessionStoragePort<C, E>,
    private readonly policy: UploadSessionPolicy<C, E>,
    private readonly newAssetId: (createdAt: Date) => string,
    private readonly now: () => Date = () => new Date(),
    private readonly verification?: UploadSessionVerificationPort<C, E>,
    /**
     * Runs after an accepted publication when deleting its staging object
     * fails, so the feature can record a durable retry obligation.
     */
    private readonly onStagingCleanupFailed?: (
      intent: UploadSessionIntent<C, E>,
    ) => Promise<void>,
  ) {}

  async create(input: {
    readonly context: RequestContext;
    readonly contentType: string;
    readonly byteSize: number;
  }): Promise<UploadSessionGrant<C>> {
    const { policy } = this;
    if (!policy.isContentType(input.contentType)) throw policy.invalidRequest();
    if (
      !Number.isInteger(input.byteSize) ||
      input.byteSize < (policy.minBytes ?? 1)
    ) {
      throw policy.invalidRequest();
    }
    if (input.byteSize > policy.maxBytes) throw policy.payloadTooLarge();

    const createdAt = this.now();
    const assetId = this.newAssetId(createdAt);
    const owner = policy.owner(input.context, assetId);
    const intent: UploadSessionIntent<C, E> = {
      ...owner,
      stagingKey: policy.stagingKey(owner),
      publishedKey: policy.publishedKey(owner),
      contentType: input.contentType,
      byteSize: input.byteSize,
      createdAt,
      expiresAt: new Date(createdAt.getTime() + policy.intentTtlMs),
      status: 'open',
    };
    const signed = await this.storage.createUploadUrl({
      environment: owner.environment,
      stagingKey: intent.stagingKey,
      contentType: intent.contentType,
      byteSize: intent.byteSize,
    });
    if (!(await this.repository.createIntent(intent, policy.rateWindowMs)))
      throw policy.rateLimited();

    return {
      assetId,
      contentType: intent.contentType,
      byteSize: intent.byteSize,
      uploadUrl: signed.url,
      uploadFields: signed.fields,
      uploadUrlExpiresAt: signed.expiresAt,
      intentExpiresAt: intent.expiresAt,
    };
  }

  async refresh(input: {
    readonly context: RequestContext;
    readonly assetId: string;
  }): Promise<UploadSessionGrant<C>> {
    const { policy } = this;
    if (!policy.isAssetId(input.assetId)) throw policy.invalidRequest();
    const owner = policy.owner(input.context, input.assetId);
    const found = await this.repository.findUpload(owner);
    if (
      found.kind !== 'intent' ||
      found.intent.status !== 'open' ||
      found.intent.expiresAt.getTime() <= this.now().getTime()
    ) {
      throw policy.notFound();
    }

    const signed = await this.storage.createUploadUrl({
      environment: found.intent.environment,
      stagingKey: found.intent.stagingKey,
      contentType: found.intent.contentType,
      byteSize: found.intent.byteSize,
    });
    const stillOpen = await this.repository.findUpload(owner);
    if (
      stillOpen.kind !== 'intent' ||
      stillOpen.intent.status !== 'open' ||
      stillOpen.intent.expiresAt.getTime() <= this.now().getTime()
    ) {
      throw policy.notFound();
    }
    return {
      assetId: found.intent.assetId,
      contentType: found.intent.contentType,
      byteSize: found.intent.byteSize,
      uploadUrl: signed.url,
      uploadFields: signed.fields,
      uploadUrlExpiresAt: signed.expiresAt,
      intentExpiresAt: found.intent.expiresAt,
    };
  }

  async complete(input: {
    readonly context: RequestContext;
    readonly assetId: string;
  }): Promise<P> {
    const { policy } = this;
    if (!policy.isAssetId(input.assetId)) throw policy.invalidRequest();
    const owner = policy.owner(input.context, input.assetId);
    const signal =
      policy.completionSignal?.(input.context.signal) ?? input.context.signal;
    {
      const found = await this.repository.findUpload(owner);
      if (found.kind === 'asset') return found.asset;
      if (
        found.kind !== 'intent' ||
        (found.intent.status !== 'open' &&
          found.intent.status !== 'publishing') ||
        found.intent.expiresAt.getTime() <= this.now().getTime()
      ) {
        throw policy.notFound();
      }

      const verificationPort = this.verification;
      const lease = verificationPort?.reserveVerification();
      try {
        const verified = await this.inspectAndVerifyStored(
          found.intent,
          owner,
          signal,
          lease,
        );
        if (verified.kind === 'asset') return verified.asset;
        return await this.publishVerifiedObject(
          found.intent,
          owner,
          signal,
          input.context.requestId,
          verified.stored,
          verified.bytes,
        );
      } finally {
        lease?.release();
      }
    }
  }
  private async inspectAndVerifyStored(
    intent: UploadSessionIntent<C, E>,
    owner: UploadSessionOwner<E>,
    signal: AbortSignal,
    lease: UploadSessionVerificationLease | undefined,
  ): Promise<
    | { readonly kind: 'asset'; readonly asset: P }
    | {
        readonly kind: 'ready';
        readonly stored: StoredUploadObject<C, E>;
        readonly bytes: Uint8Array;
      }
  > {
    const { policy } = this;
    const verificationPort = this.verification;
    let stored: StoredUploadObject<C, E> | undefined;
    try {
      stored = await this.storage.inspectObject(
        {
          environment: intent.environment,
          stagingKey: intent.stagingKey,
          contentType: intent.contentType,
          byteSize: intent.byteSize,
        },
        signal,
      );
    } catch (error) {
      if (error instanceof UploadSessionVerificationRefusal) {
        await this.rejectRefused(intent, signal);
        throw error.refusal;
      }
      throw error;
    }
    if (stored === undefined) {
      const current = await this.repository.findUpload(owner);
      if (current.kind === 'asset')
        return { kind: 'asset', asset: current.asset };
      throw policy.notFound();
    }
    let bytes = stored.bytes;
    if (verificationPort !== undefined && lease !== undefined) {
      const refusal = verificationPort.invalidStoredObject?.(stored, intent);
      const verification =
        refusal === undefined
          ? await verificationPort.verify({
              contentType: stored.contentType ?? intent.contentType,
              bytes: stored.bytes,
              signal,
              lease,
            })
          : undefined;
      bytes =
        verification?.kind === 'sanitized' ? verification.bytes : stored.bytes;
      if (refusal !== undefined || verification?.kind !== 'sanitized') {
        await this.rejectRefused(intent, signal);
        throw (
          refusal ??
          (verification?.kind === 'too_large'
            ? policy.payloadTooLarge()
            : policy.invalidRequest())
        );
      }
    }
    return { kind: 'ready', stored, bytes };
  }

  private async publishVerifiedObject(
    intent: UploadSessionIntent<C, E>,
    owner: UploadSessionOwner<E>,
    signal: AbortSignal,
    requestId: string,
    stored: StoredUploadObject<C, E>,
    bytes: Uint8Array,
  ): Promise<P> {
    const { policy } = this;
    if (signal.aborted) throw policy.storageUnavailable();

    const publicationStartedAt = this.now();
    const reservation = await this.repository.beginPublication({
      owner,
      now: publicationStartedAt,
      rateWindowMs: policy.rateWindowMs,
    });
    if (reservation === 'published') {
      const current = await this.repository.findUpload(owner);
      if (current.kind === 'asset') return current.asset;
      throw policy.notFound();
    }
    if (reservation === 'limited') throw policy.rateLimited();
    if (reservation === 'in_progress') {
      const aborted = (): boolean => signal.aborted;
      while (policy.waitForPublication === true && !aborted()) {
        const current = await this.repository.findUpload(owner);
        if (current.kind === 'asset') return current.asset;
        if (current.kind === 'missing') throw policy.notFound();
        await new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout>;
          const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            resolve();
          };
          timer = setTimeout(finish, 25);
          signal.addEventListener('abort', finish, { once: true });
        });
      }
      const current = await this.repository.findUpload(owner);
      if (current.kind === 'asset') return current.asset;
      if (current.kind === 'missing') throw policy.notFound();
      throw policy.storageUnavailable(
        'Upload publication is already in progress',
      );
    }
    if (reservation === 'missing') throw policy.notFound();
    if (reservation !== 'started' && typeof reservation !== 'object')
      throw policy.notFound();
    const reservationId =
      typeof reservation === 'object' ? reservation.reservationId : undefined;
    const publishedKey =
      typeof reservation === 'object'
        ? reservation.publishedKey
        : intent.publishedKey;
    // A feature with generation keys publishes to the attempt's own key and
    // copies it to the public key only after the publication commits; a late
    // write from an old attempt then cannot reach the public key (#1206).
    const generationKey =
      typeof reservation === 'object' ? reservation.generationKey : undefined;
    const writeKey =
      generationKey !== undefined && this.storage.promoteObject !== undefined
        ? generationKey
        : publishedKey;
    let imageUrl: string | undefined;
    try {
      const abortedAtPublish = (): boolean => signal.aborted;
      if (abortedAtPublish()) throw policy.storageUnavailable();
      imageUrl = this.storage.publicUrl({
        environment: intent.environment,
        publishedKey,
      });
      await this.storage.publishObject(
        {
          environment: intent.environment,
          stagingKey: intent.stagingKey,
          publishedKey: writeKey,
          contentType: stored.contentType ?? intent.contentType,
          bytes,
          byteSize: stored.byteSize ?? intent.byteSize,
        },
        signal,
      );
    } catch (error) {
      if (
        error instanceof UploadSessionVerificationRefusal &&
        reservationId !== undefined
      ) {
        await this.rejectRefused(intent, signal, reservationId);
        throw error.refusal;
      }
      await this.repository.releasePublication(
        owner,
        publicationStartedAt,
        reservationId,
        imageUrl === undefined,
        // A rejected object write has no proven outcome: the origin may still
        // apply it later, so the release marks it unresolved (#1206).
        !(error instanceof UploadSessionVerificationRefusal),
      );
      if (error instanceof UploadSessionVerificationRefusal) {
        await this.rejectRefused(intent, signal);
        throw error.refusal;
      }
      throw error;
    }

    let asset: P | 'revoked' | undefined;
    try {
      asset = await this.repository.markPublished({
        owner,
        now: this.now(),
        publicationStartedAt,
        imageUrl,
        requestId,
        contentType: stored.contentType ?? intent.contentType,
        byteSize: stored.byteSize ?? intent.byteSize,
        ...(reservationId === undefined ? {} : { reservationId }),
        // With generation keys the public key is copied under the
        // repository's publication lock, after the row commits and only while
        // not revoked (#1206).
        ...(writeKey !== publishedKey &&
        this.storage.promoteObject !== undefined
          ? {
              promote: async (sourceKey: string): Promise<void> => {
                if (this.storage.promoteObject === undefined) return;
                await this.storage.promoteObject(
                  {
                    environment: intent.environment,
                    sourceKey,
                    publishedKey,
                  },
                  signal,
                );
              },
            }
          : {}),
      });
    } catch (error) {
      await this.releaseAfterFailedMark(
        owner,
        publicationStartedAt,
        reservationId,
        // The mark transaction (including the public copy) failed with an
        // unknown storage outcome: the origin may still write.
        true,
      );
      throw error;
    }
    if (asset === undefined)
      await this.releaseAfterFailedMark(
        owner,
        publicationStartedAt,
        reservationId,
        true,
      );
    if (asset === 'revoked') {
      // Remove both the public object and whatever this attempt wrote, so a
      // revoked asset leaves no object behind.
      for (const key of new Set([publishedKey, writeKey])) {
        try {
          await this.storage.deletePublishedObject({
            environment: intent.environment,
            publishedKey: key,
          });
        } catch {
          // The operator's revoke re-run reports the edge still serving.
        }
      }
      throw policy.notFound();
    }
    if (asset === undefined) throw policy.storageUnavailable();
    if (writeKey !== publishedKey) {
      // The public copy is committed; the attempt's own object is no longer
      // reachable through any record and is removed here. A failure leaves it
      // for the sweep.
      try {
        await this.storage.deletePublishedObject({
          environment: intent.environment,
          publishedKey: writeKey,
        });
      } catch {
        // The sweep removes the orphan generation object.
      }
    }
    await this.deleteStaging(intent, signal);
    return asset;
  }

  private async rejectRefused(
    intent: UploadSessionIntent<C, E>,
    signal: AbortSignal,
    reservationId?: string,
  ): Promise<void> {
    const claimed = await this.repository.claimRefusal?.(intent, reservationId);
    if (claimed === false) return;
    const cleaned = await this.deleteRefused(intent, signal);
    await this.repository.rejectIntent(intent, this.now(), cleaned);
  }

  private async deleteRefused(
    intent: UploadSessionIntent<C, E>,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (this.storage.deleteRefusedObject !== undefined) {
      try {
        return await this.storage.deleteRefusedObject(intent, signal);
      } catch {
        return false;
      }
    }
    try {
      await this.deleteStaging(intent, signal);
      return true;
    } catch {
      return false;
    }
  }

  private async deleteStaging(
    intent: UploadSessionIntent<C, E>,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.storage.deleteStagingObject(
        {
          environment: intent.environment,
          stagingKey: intent.stagingKey,
        },
        signal,
      );
    } catch {
      // The sweep retries a failed staging deletion.
      await this.onStagingCleanupFailed?.(intent).catch(() => undefined);
    }
  }

  private async releaseAfterFailedMark(
    owner: UploadSessionOwner<E>,
    publicationStartedAt: Date,
    reservationId?: string,
    unresolved = false,
  ): Promise<void> {
    try {
      await this.repository.releasePublication(
        owner,
        publicationStartedAt,
        reservationId,
        false,
        unresolved,
      );
    } catch {
      // The lease lapses, so the slot frees without an explicit release.
    }
  }
}
