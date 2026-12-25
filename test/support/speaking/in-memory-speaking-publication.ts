import { randomUUID } from 'node:crypto';

import type {
  SpeakingAudioUploadLookup,
  SpeakingAudioUploadOwner,
  SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import type { SpeakingAudioAsset } from '@/modules/speaking/audio/domain/speaking-audio-asset';

interface StoredReservation {
  readonly reservationId: string;
  readonly owner: SpeakingAudioUploadOwner;
  readonly objectKey: string;
  readonly expiresAt: Date;
  status: 'active' | 'abandoned';
}

export interface InMemorySpeakingPublicationOptions {
  readonly now: () => Date;
  readonly findUpload: (
    owner: SpeakingAudioUploadOwner,
  ) => Promise<SpeakingAudioUploadLookup>;
  /** Stores the published asset and consumes its upload intent in one commit. */
  readonly commitAsset: (asset: SpeakingAudioAsset) => void;
  /** Runs before the commit point; throwing leaves all state unchanged. */
  readonly beforeCommit?: () => Promise<void>;
}

function sameOwner(
  left: SpeakingAudioUploadOwner,
  right: SpeakingAudioUploadOwner,
): boolean {
  return (
    left.assetId === right.assetId &&
    left.organizationId === right.organizationId &&
    left.endUserId === right.endUserId &&
    left.environment === right.environment
  );
}

/**
 * In-memory stand-in for PostgresSpeakingAudioPublicationRepository. Reservation
 * ids and object keys use the same `pub_<uuid>` format and the database clock's
 * expiry checks, and an asset only becomes visible on commit. Methods are bound
 * arrow properties so fakes can expose them directly.
 */
export class InMemorySpeakingPublication {
  readonly reservations = new Map<string, StoredReservation>();

  constructor(private readonly options: InMemorySpeakingPublicationOptions) {}

  clear(): void {
    this.reservations.clear();
  }

  readonly beginPublication: SpeakingAudioUploadRepositoryPort['beginPublication'] =
    async (input) => {
      const found = await this.options.findUpload(input.owner);
      if (found.kind !== 'intent') {
        return found.kind === 'asset' ? 'published' : 'missing';
      }
      if (
        found.intent.status !== 'open' ||
        found.intent.expiresAt.getTime() <= input.now.getTime()
      ) {
        return 'missing';
      }
      for (const existing of this.reservations.values()) {
        if (
          existing.status !== 'active' ||
          !sameOwner(existing.owner, input.owner)
        ) {
          continue;
        }
        if (existing.expiresAt.getTime() <= input.now.getTime()) {
          existing.status = 'abandoned';
        } else {
          return 'in_progress';
        }
      }
      const reservationId = `pub_${randomUUID()}`;
      const objectKey =
        `orgs/${input.owner.organizationId}/speaking/${input.owner.assetId}` +
        `/publication/${reservationId}`;
      this.reservations.set(reservationId, {
        reservationId,
        owner: input.owner,
        objectKey,
        expiresAt: new Date(input.now.getTime() + input.reservationTtlMs),
        status: 'active',
      });
      return { reservationId, objectKey };
    };

  readonly finalizePublication: SpeakingAudioUploadRepositoryPort['finalizePublication'] =
    async (input) => {
      const found = await this.options.findUpload(input.owner);
      if (found.kind !== 'intent') {
        return found.kind === 'asset'
          ? { asset: found.asset, created: false }
          : undefined;
      }
      const now = this.options.now();
      if (
        found.intent.status !== 'open' ||
        found.intent.expiresAt.getTime() <= now.getTime()
      ) {
        return undefined;
      }
      const reservation = this.reservations.get(input.reservationId);
      if (
        reservation?.status !== 'active' ||
        !sameOwner(reservation.owner, input.owner) ||
        reservation.expiresAt.getTime() <= now.getTime()
      ) {
        return undefined;
      }
      await this.options.beforeCommit?.();
      const asset: SpeakingAudioAsset = {
        assetId: found.intent.assetId,
        organizationId: found.intent.organizationId,
        endUserId: found.intent.endUserId,
        environment: found.intent.environment,
        objectKey: reservation.objectKey,
        contentType: found.intent.contentType,
        byteSize: found.intent.byteSize,
        acceptedAt: input.acceptedAt,
        retentionExpiresAt: input.retentionExpiresAt,
      };
      this.reservations.delete(input.reservationId);
      this.options.commitAsset(asset);
      return { asset, created: true };
    };

  readonly releasePublication: SpeakingAudioUploadRepositoryPort['releasePublication'] =
    async (input) => {
      const reservation = this.reservations.get(input.reservationId);
      if (
        reservation?.status === 'active' &&
        sameOwner(reservation.owner, input.owner)
      ) {
        reservation.status = 'abandoned';
      }
    };
}
