import { randomBytes } from 'node:crypto';
import type {
  EraseAccountAvatar,
  EraseUserAccountPort,
  ErasureStoreStatus,
  UserAccountErasureResult,
  UserAccountErasureStore,
} from './user-account-erasure.port';

const PLACEHOLDER_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const PLACEHOLDER_PATTERN = /^closed~[a-z2-7]{24}$/;

export function newErasurePlaceholder(): string {
  return `closed~${Array.from(randomBytes(24), (byte) => PLACEHOLDER_ALPHABET[byte & 31]).join('')}`;
}

export function identityAlreadyErased(
  username: string,
  emailCount: number,
): boolean {
  return emailCount === 0 && PLACEHOLDER_PATTERN.test(username);
}

export function erasureStatusFor(count: number): ErasureStoreStatus {
  return count === 0 ? 'already absent' : 'erased';
}

export function confirmedErasure(status: ErasureStoreStatus): boolean {
  return status === 'erased' || status === 'already absent';
}

export class EraseUserAccount implements EraseUserAccountPort {
  constructor(
    private readonly persistence: UserAccountErasureStore,
    private readonly eraseAvatar: EraseAccountAvatar,
  ) {}

  async erase(userAccountId: string): Promise<UserAccountErasureResult> {
    const status = await this.persistence.accountStatus(userAccountId);
    if (status === undefined) return { kind: 'not_found' };
    if (status !== 'closed') return { kind: 'not_closed' };
    await this.persistence.beginWorkflow(userAccountId);
    const stores = {
      avatar: await this.eraseAvatar(userAccountId).catch(
        () => 'failed' as const,
      ),
      ...(await this.persistence.eraseCredentials(userAccountId)),
      ...(await this.persistence.eraseIdentity(userAccountId)),
    };
    await this.persistence.recordWorkflow(userAccountId, stores);
    return {
      kind: Object.values(stores).every(confirmedErasure)
        ? 'erased'
        : 'incomplete',
      stores,
    };
  }

  close(): Promise<void> {
    return this.persistence.close();
  }
}
