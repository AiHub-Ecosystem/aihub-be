import type {
  LoginIdentity,
  RegisterLocalAccountInput,
  UserAccountRepositoryPort,
} from '@/modules/auth/accounts/application/user-account.port';
import type { LocalAccountStatus } from '@/modules/auth/local-credentials/public/local-auth';
import type { LegalAcceptanceStatus } from '@/modules/auth/public/legal-acceptance';
import { AuthIdentityConflictError } from '@/modules/auth/shared/application/auth-identity-conflict.error';
import type { InMemoryAuthState } from './in-memory-auth.state';

export class InMemoryUserAccountAdapter implements UserAccountRepositoryPort {
  /** Authoritative reads actually performed, so a bound regression can count them. */
  readonly reads = { status: 0, username: 0 };

  constructor(private readonly state: InMemoryAuthState) {}

  async register(
    input: RegisterLocalAccountInput,
  ): Promise<'queued' | 'suppressed'> {
    const accounts = [...this.state.accounts.values()];
    const sameEmail = accounts.find((account) => account.email === input.email);
    const sameUsername = accounts.find(
      (account) => account.username === input.username,
    );
    if (
      (sameEmail !== undefined &&
        sameEmail.status !== 'pending_verification') ||
      (sameUsername !== undefined && sameUsername.userId !== sameEmail?.userId)
    ) {
      throw new AuthIdentityConflictError();
    }

    const userId =
      sameEmail?.userId ?? `usr_in_memory_${this.state.accounts.size + 1}`;
    this.state.accounts.set(userId, {
      userId,
      username: input.username,
      email: input.email,
      status: 'pending_verification',
      passwordHash: input.passwordHash,
    });
    if (input.legalAcceptance !== undefined) {
      for (const [documentKind, documentVersion] of [
        ['terms_of_service', input.legalAcceptance.termsOfServiceVersion],
        ['privacy_policy', input.legalAcceptance.privacyPolicyVersion],
      ] as const) {
        this.state.legalAcceptances.push({
          id: `lac_mem_${this.state.legalAcceptances.length + 1}`,
          userAccountId: userId,
          scope: 'account',
          documentKind,
          documentVersion,
          acceptedAt: input.now,
        });
      }
    }
    for (const token of this.state.verificationTokens.values()) {
      if (token.userId === userId && token.consumedAt === undefined) {
        token.consumedAt = input.now;
        token.consumedReason = 'superseded';
      }
    }
    this.state.verificationTokens.set(input.tokenHash, {
      tokenId: input.tokenId,
      userId,
      expiresAt: input.tokenExpiresAt,
      browserBindingHash: input.browserBindingHash,
      consumedAt: undefined,
      consumedReason: undefined,
      signedInAt: undefined,
      requiresPassword: input.requiresPassword,
      passwordFailures: 0,
    });
    if (input.emailDelivery !== undefined) {
      this.state.emailDeliveryRequests.push(input.emailDelivery);
    }
    return 'queued';
  }

  async findLoginIdentityByEmail(
    email: string,
  ): Promise<LoginIdentity | undefined> {
    const account = [...this.state.accounts.values()].find(
      (candidate) => candidate.email === email,
    );
    if (account === undefined) {
      return undefined;
    }
    return {
      userId: account.userId,
      email: account.email,
      passwordHash: account.passwordHash,
      status: account.status,
    };
  }

  async findLoginIdentityByUserId(
    userId: string,
  ): Promise<LoginIdentity | undefined> {
    const account = this.state.accounts.get(userId);
    if (account === undefined) return undefined;
    return {
      userId: account.userId,
      email: account.email,
      passwordHash: account.passwordHash,
      status: account.status,
    };
  }

  async updatePasswordHash(
    input: Parameters<UserAccountRepositoryPort['updatePasswordHash']>[0],
  ): Promise<boolean> {
    const account = this.state.accounts.get(input.userId);
    if (
      account === undefined ||
      account.passwordHash !== input.expectedPasswordHash
    ) {
      return false;
    }
    account.passwordHash = input.passwordHash;
    return true;
  }

  async findUserAccountStatus(
    userId: string,
  ): Promise<LocalAccountStatus | undefined> {
    this.reads.status += 1;
    return this.state.accounts.get(userId)?.status;
  }

  async findActiveUsername(userId: string): Promise<string | undefined> {
    this.reads.username += 1;
    const account = this.state.accounts.get(userId);
    return account?.status === 'active' ? account.username : undefined;
  }

  async legalAcceptanceStatus(
    userId: string,
    current: {
      readonly termsOfService: string;
      readonly privacyPolicy: string;
    },
  ): Promise<LegalAcceptanceStatus> {
    const rows = this.state.legalAcceptances.filter(
      (row) => row.userAccountId === userId && row.scope === 'account',
    );
    const latest = (kind: 'terms_of_service' | 'privacy_policy') =>
      rows
        .filter((row) => row.documentKind === kind)
        .sort(
          (a, b) =>
            b.acceptedAt.getTime() - a.acceptedAt.getTime() ||
            b.id.localeCompare(a.id),
        )[0]?.documentVersion ?? null;
    const hasCurrent = (
      kind: 'terms_of_service' | 'privacy_policy',
      version: string,
    ) =>
      rows.some(
        (row) => row.documentKind === kind && row.documentVersion === version,
      );
    return {
      accepted: {
        termsOfService: latest('terms_of_service'),
        privacyPolicy: latest('privacy_policy'),
      },
      requiresAcceptance:
        !hasCurrent('terms_of_service', current.termsOfService) ||
        !hasCurrent('privacy_policy', current.privacyPolicy),
    };
  }

  async recordLegalAcceptances(
    userId: string,
    kinds: readonly {
      readonly documentKind: 'terms_of_service' | 'privacy_policy';
      readonly documentVersion: string;
    }[],
    now: Date,
    current: {
      readonly termsOfService: string;
      readonly privacyPolicy: string;
    },
  ): Promise<
    | { readonly kind: 'account_inactive' }
    | { readonly kind: 'recorded'; readonly status: LegalAcceptanceStatus }
  > {
    if (this.state.accounts.get(userId)?.status !== 'active')
      return { kind: 'account_inactive' };
    for (const item of kinds) {
      if (
        !this.state.legalAcceptances.some(
          (row) =>
            row.userAccountId === userId &&
            row.scope === 'account' &&
            row.documentKind === item.documentKind &&
            row.documentVersion === item.documentVersion,
        )
      ) {
        this.state.legalAcceptances.push({
          id: `lac_mem_${this.state.legalAcceptances.length + 1}`,
          userAccountId: userId,
          scope: 'account',
          ...item,
          acceptedAt: now,
        });
      }
    }
    return {
      kind: 'recorded',
      status: await this.legalAcceptanceStatus(userId, current),
    };
  }
}
