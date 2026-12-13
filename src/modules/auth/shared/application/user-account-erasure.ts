import { randomBytes } from 'node:crypto';
import type {
  EraseAccountAvatar,
  EraseUserAccountPort,
  ErasureStoreStatus,
  UserAccountErasureResult,
  UserAccountErasureStepName,
  UserAccountErasureStore,
  UserAccountErasureStores,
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
    const stores = {} as Record<UserAccountErasureStepName, ErasureStoreStatus>;
    const avatarClaim = await this.persistence.claimStep(
      userAccountId,
      'avatar',
    );
    if (avatarClaim.kind === 'settled') {
      stores.avatar = avatarClaim.status;
    } else {
      let avatarStatus: ErasureStoreStatus;
      try {
        avatarStatus = await this.eraseAvatar(userAccountId);
      } catch {
        avatarStatus = 'failed';
      }
      const recorded = await this.persistence.recordStep(
        userAccountId,
        'avatar',
        avatarClaim.claimToken,
        avatarStatus,
        avatarStatus === 'failed' ? 'effect_failed' : undefined,
      );
      if (recorded) {
        stores.avatar = avatarStatus;
      } else {
        const current = await this.persistence.claimStep(
          userAccountId,
          'avatar',
        );
        stores.avatar =
          current.kind === 'settled' ? current.status : 'in progress';
      }
    }
    for (const stepName of [
      'user_mfa_factors',
      'user_mfa_recovery_codes',
      'refresh_tokens',
      'web_sessions',
      'email_verification_tokens',
      'password_reset_tokens',
    ] as const) {
      stores[stepName] = await this.persistence.eraseCredential(
        userAccountId,
        stepName,
      );
    }
    Object.assign(stores, await this.persistence.eraseIdentity(userAccountId));
    await this.persistence.finalizeWorkflow(userAccountId);
    return {
      kind: Object.values(stores).every(confirmedErasure)
        ? 'erased'
        : 'incomplete',
      // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- narrows the mapped stores back to the port's record type
      stores: stores as UserAccountErasureStores,
    };
  }

  async close(): Promise<void> {
    return this.persistence.close();
  }
}
