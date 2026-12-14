import type { AvatarRepositoryPort } from '@/modules/avatar/application/avatar-repository.port';
import type { AvatarStoragePort } from '@/modules/avatar/application/avatar-storage.port';
import {
  avatarObjectKey,
  isAvatarObjectKey,
} from '@/modules/avatar/domain/avatar';

const OBJECTS_PER_PASS = 20;
const PASS_DEADLINE_MS = 20_000;

export type AvatarErasureStatus =
  | 'erased'
  | 'already absent'
  | 'in progress'
  | 'failed';

export class AvatarErasure {
  constructor(
    private readonly repository: AvatarRepositoryPort,
    private readonly storage: Pick<
      AvatarStoragePort,
      'listObjects' | 'describeFinalObject' | 'deleteObject'
    >,
  ) {}

  async erase(userId: string): Promise<AvatarErasureStatus> {
    const signal = AbortSignal.timeout(PASS_DEADLINE_MS);
    try {
      return await this.repository.withUserLock(userId, async (repository) => {
        if ((await repository.lockAccountStatus(userId)) !== 'closed')
          return 'failed';
        const avatar = await repository.findByUser(userId);
        const currentKey = avatar?.objectKey;
        if (
          avatar !== undefined &&
          (currentKey !== avatarObjectKey(userId, avatar.assetId) ||
            !isAvatarObjectKey(avatar.objectKey))
        )
          return 'failed';

        const prefix = `users/${userId}/avatar/`;
        if (await repository.hasPendingPublicWrite(prefix))
          return 'in progress';
        const keys = new Set<string>();
        const progress = { deleted: false };
        const eraseObject = async (key: string): Promise<boolean> => {
          signal.throwIfAborted();
          keys.add(key);
          if (
            (await this.storage.describeFinalObject(key, signal)) === undefined
          )
            return true;
          await this.storage.deleteObject(key, signal);
          if (
            (await this.storage.describeFinalObject(key, signal)) !== undefined
          )
            return false;
          progress.deleted = true;
          return true;
        };
        try {
          if (currentKey !== undefined && !(await eraseObject(currentKey)))
            return 'failed';
          for await (const { objectKey } of this.storage.listObjects(
            prefix,
            undefined,
            signal,
          )) {
            signal.throwIfAborted();
            if (
              !objectKey.startsWith(prefix) ||
              !isAvatarObjectKey(objectKey) ||
              keys.has(objectKey)
            )
              continue;
            if (keys.size === OBJECTS_PER_PASS) return 'in progress';
            if (!(await eraseObject(objectKey))) return 'failed';
          }
        } catch {
          return signal.aborted ? 'in progress' : 'failed';
        }
        if (signal.aborted) return 'in progress';
        const removed = await repository.eraseClosedAvatarRecords(
          userId,
          avatar?.assetId,
        );
        return removed || progress.deleted ? 'erased' : 'already absent';
      });
    } catch {
      return 'failed';
    }
  }
}
