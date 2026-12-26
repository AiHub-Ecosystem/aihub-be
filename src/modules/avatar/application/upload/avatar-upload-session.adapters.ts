import { AppError } from '@/common/errors/app-error';
import {
  AVATAR_COMPLETION_WINDOW_MS,
  AVATAR_UPLOAD_URL_TTL_SECONDS,
  type Avatar,
  type AvatarContentType,
  avatarObjectKey,
} from '@/modules/avatar/domain/avatar';
import type {
  UploadSessionIntent as IntentBase,
  UploadSessionLookup as LookupBase,
  UploadSessionOwner as OwnerBase,
  PublishedUploadSession as PubBase,
  UploadSessionRepositoryPort,
} from '@/modules/uploads/public';

type CorePublished = PubBase<AvatarContentType, 'production'>;
type CoreIntent = IntentBase<AvatarContentType, 'production'>;
type CoreLookup = LookupBase<AvatarContentType, 'production'>;
type CoreOwner = OwnerBase<'production'>;
import type {
  AvatarAuditEvent,
  AvatarRepositoryPort,
} from '@/modules/avatar/application/avatar-repository.port';
import { storageUnavailable } from './avatar-upload-session.policy';
import type { AvatarCoreStorageAdapter } from './avatar-upload-session.storage-adapter';
import {
  AVATAR_OPEN_UPLOAD_MAX,
  AVATAR_PUBLICATION_HOLD_TIMEOUT_MS,
  AVATAR_UPLOAD_ISSUANCE_MAX,
  AVATAR_UPLOAD_ISSUANCE_WINDOW_MS,
} from './avatar-upload.policy';

export function avatarChanged(): AppError {
  return new AppError({
    code: 'AVATAR_CHANGED',
    message: 'The Avatar was changed by another request',
    retryable: false,
  });
}

function coreAsset(avatar: Avatar, created: boolean): CorePublished {
  return {
    assetId: avatar.assetId,
    endUserId: avatar.userId,
    environment: 'production',
    stagingKey: avatar.objectKey,
    publishedKey: avatar.objectKey,
    contentType: avatar.contentType,
    byteSize: avatar.byteSize,
    createdAt: avatar.acceptedAt,
    expiresAt: avatar.acceptedAt,
    status: 'published',
    publishedAt: avatar.acceptedAt,
    imageUrl: avatar.objectKey,
    created,
  };
}

function audit(
  action: AvatarAuditEvent['action'],
  assetId: string,
  requestId: string | undefined,
  occurredAt: Date,
): AvatarAuditEvent {
  return { action, assetId, requestId: requestId ?? '', occurredAt };
}

type Gate =
  | {
      readonly kind: 'accepted';
      readonly avatar: Avatar;
      readonly requestId: string | undefined;
    }
  | { readonly kind: 'refused' };

type GateResult =
  | { readonly avatar: Avatar; readonly created: boolean }
  | undefined;

interface OpenGate {
  readonly startedAt: number;
  decide(result: Gate): void;
  readonly result: Promise<GateResult>;
  /** Frees the publication when its caller never comes back (#2585). */
  expiry?: ReturnType<typeof setTimeout>;
}

export class AvatarCoreRepositoryAdapter
  implements UploadSessionRepositoryPort<AvatarContentType, 'production'>
{
  private readonly gates = new Map<string, OpenGate>();

  constructor(
    private readonly repository: AvatarRepositoryPort,
    private readonly now: () => Date = () => new Date(),
    private readonly storage?: AvatarCoreStorageAdapter,
  ) {}

  async createIntent(
    intent: CoreIntent,
    rateWindowMs?: number,
  ): Promise<boolean> {
    return this.repository.grantUpload(
      {
        userId: intent.endUserId,
        assetId: intent.assetId,
        objectKey: intent.stagingKey,
        expiresAt: intent.expiresAt,
        createdAt: intent.createdAt,
      },
      {
        openLimit: AVATAR_OPEN_UPLOAD_MAX,
        issuanceLimit: AVATAR_UPLOAD_ISSUANCE_MAX,
        issuanceWindowMs: rateWindowMs ?? AVATAR_UPLOAD_ISSUANCE_WINDOW_MS,
      },
    );
  }

  async findUpload(owner: CoreOwner): Promise<CoreLookup> {
    const userId = owner.endUserId;
    const current = await this.repository.findByUser(userId);
    if (current?.assetId === owner.assetId) {
      return { kind: 'asset', asset: coreAsset(current, false) };
    }
    const grants = await this.repository.openUploadGrants(userId, this.now());
    const grant = grants.find((row) => row.assetId === owner.assetId);
    if (grant === undefined) {
      // The grant is rate-limit bookkeeping, not a completion precondition:
      // a direct caller may complete staged bytes it never requested a URL for.
      const now = this.now();
      return {
        kind: 'intent',
        intent: {
          assetId: owner.assetId,
          endUserId: userId,
          environment: 'production',
          stagingKey: avatarObjectKey(userId, owner.assetId),
          publishedKey: avatarObjectKey(userId, owner.assetId),
          contentType: 'image/jpeg',
          byteSize: 0,
          createdAt: now,
          expiresAt: new Date(now.getTime() + AVATAR_COMPLETION_WINDOW_MS),
          status: 'open',
        },
      };
    }
    return {
      kind: 'intent',
      intent: {
        assetId: grant.assetId,
        endUserId: userId,
        environment: 'production',
        stagingKey: grant.objectKey,
        publishedKey: avatarObjectKey(userId, grant.assetId),
        contentType: 'image/jpeg',
        byteSize: 0,
        createdAt: new Date(
          grant.expiresAt.getTime() - AVATAR_UPLOAD_URL_TTL_SECONDS * 1000,
        ),
        expiresAt: grant.expiresAt,
        status: 'open',
      },
    };
  }

  async rejectIntent(owner: CoreOwner): Promise<void> {
    await this.repository.consumeUploadGrant(owner.endUserId, owner.assetId);
  }

  async beginPublication(input: {
    readonly owner: CoreOwner;
    readonly now: Date;
  }): Promise<'started' | 'published' | 'limited' | 'in_progress' | 'missing'> {
    const found = await this.findUpload(input.owner);
    if (found.kind === 'asset') return 'published';
    if (found.kind !== 'intent') return 'missing';

    const userId = input.owner.endUserId;
    const key = avatarObjectKey(userId, input.owner.assetId);
    if (this.gates.has(key)) return 'in_progress';
    if (!(await this.repository.reservePublicWrite(key)))
      throw storageUnavailable();
    const gate = Promise.withResolvers<Gate>();
    const ready = Promise.withResolvers<'started'>();
    const result = this.repository.withUserLock(userId, async (avatars) => {
      if ((await avatars.lockAccountStatus(userId)) !== 'active')
        return undefined;
      const previous = await avatars.findByUser(userId);
      if (previous?.assetId === input.owner.assetId) {
        return { avatar: previous, created: false };
      }
      ready.resolve('started');
      const prepared = await gate.promise;
      if (prepared.kind === 'refused') return undefined;
      if (previous === undefined) {
        const recorded = await avatars.record(
          prepared.avatar,
          audit(
            'avatar.set',
            prepared.avatar.assetId,
            prepared.requestId,
            input.now,
          ),
        );
        if (recorded.kind === 'exists') {
          const current = await avatars.findByUser(userId);
          if (current?.assetId !== prepared.avatar.assetId)
            throw avatarChanged();
          return {
            avatar: current,
            created: false,
          };
        }
        return {
          avatar: recorded.avatar,
          created: true,
        };
      }
      const replaced = await avatars.replace(
        previous.assetId,
        prepared.avatar,
        audit(
          'avatar.replaced',
          prepared.avatar.assetId,
          prepared.requestId,
          input.now,
        ),
      );
      if (!replaced) {
        const current = await avatars.findByUser(userId);
        if (current?.assetId !== prepared.avatar.assetId) throw avatarChanged();
        return {
          avatar: current,
          created: false,
        };
      }
      return {
        avatar: prepared.avatar,
        created: true,
      };
    });
    // #2117: observe now; the transaction may reject while storage publication is still pending, before any later `await gate.result`.
    result.catch(() => undefined);
    const open: OpenGate = {
      startedAt: input.now.getTime(),
      decide: gate.resolve,
      result,
    };
    this.gates.set(key, open);
    let outcome: 'started' | 'published' | 'missing' | undefined;
    try {
      outcome = await Promise.race([
        ready.promise,
        result.then((settled) =>
          settled === undefined ? ('missing' as const) : ('published' as const),
        ),
      ]);
      if (outcome === 'started') {
        open.expiry = setTimeout(() => {
          // A failed settle leaves the reservation for the operator, as an
          // interrupted write does (docs/operations/deploy-vps.md).
          this.abandonPublication(key, open).catch(() => undefined);
        }, AVATAR_PUBLICATION_HOLD_TIMEOUT_MS);
        open.expiry.unref();
      }
      return outcome;
    } finally {
      if (outcome !== 'started') {
        this.gates.delete(key);
        await this.repository.settlePublicWrite(key);
      }
    }
  }

  async markPublished(input: {
    readonly owner: CoreOwner;
    readonly now: Date;
    readonly publicationStartedAt: Date;
    readonly imageUrl: string;
    readonly requestId?: string;
    readonly contentType?: AvatarContentType;
    readonly byteSize?: number;
  }): Promise<CorePublished | 'revoked' | undefined> {
    const objectKey = avatarObjectKey(
      input.owner.endUserId,
      input.owner.assetId,
    );
    const gate = this.claimGate(objectKey, input.publicationStartedAt);
    if (gate === undefined) return undefined;
    const landed = this.storage?.publishedDescriptor(objectKey);
    // The core always supplies a content type; the placeholder matches the
    // one `findUpload` declares for an Avatar intent.
    const contentType =
      landed?.contentType ?? input.contentType ?? 'image/jpeg';
    const avatar: Avatar = {
      assetId: input.owner.assetId,
      userId: input.owner.endUserId,
      objectKey,
      contentType,
      byteSize: landed?.byteSize ?? input.byteSize ?? 0,
      acceptedAt: input.now,
    };
    gate.decide({ kind: 'accepted', avatar, requestId: input.requestId });
    let result: GateResult;
    try {
      result = await gate.result;
    } finally {
      await this.finishPublication(objectKey);
    }
    await this.repository.consumeUploadGrant(
      input.owner.endUserId,
      input.owner.assetId,
    );
    if (result === undefined) return undefined;
    return coreAsset(result.avatar, result.created);
  }

  async releasePublication(
    owner: CoreOwner,
    publicationStartedAt: Date,
    _reservationId?: string,
    beforeStorageWrite = false,
  ): Promise<void> {
    const key = avatarObjectKey(owner.endUserId, owner.assetId);
    const gate = this.claimGate(key, publicationStartedAt);
    if (gate === undefined) {
      // This publication expired. A reservation left on the key may belong to
      // another process by now, so only this process's write record is dropped.
      if (!this.gates.has(key)) this.storage?.takeSettledWrite(key);
      return;
    }
    await this.refusePublication(key, gate, beforeStorageWrite);
  }

  /** The caller's own open gate, no longer due to expire. */
  private claimGate(
    key: string,
    publicationStartedAt: Date,
  ): OpenGate | undefined {
    const gate = this.gates.get(key);
    if (gate?.startedAt !== publicationStartedAt.getTime()) return undefined;
    clearTimeout(gate.expiry);
    return gate;
  }

  private async abandonPublication(key: string, gate: OpenGate): Promise<void> {
    // An origin write without a proven outcome keeps its reservation, so
    // account erasure still waits for it (#652).
    await this.refusePublication(
      key,
      gate,
      this.storage?.hasUnresolvedWrite(key) === false,
    );
  }

  private async refusePublication(
    key: string,
    gate: OpenGate,
    beforeStorageWrite: boolean,
  ): Promise<void> {
    gate.decide({ kind: 'refused' });
    try {
      await gate.result;
    } finally {
      await this.finishPublication(key, beforeStorageWrite);
    }
  }

  private async finishPublication(
    key: string,
    beforeStorageWrite = false,
  ): Promise<void> {
    this.gates.delete(key);
    const settled = this.storage?.takeSettledWrite(key);
    if (settled === true || beforeStorageWrite)
      await this.repository.settlePublicWrite(key);
  }
}
