import type { LocalAccountStatus } from '@/modules/auth/local-credentials/public/local-auth';
import type { LegalAcceptanceStatus } from '@/modules/auth/public/legal-acceptance';

import type { QueueEmailDeliveryRequestInput } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';

export interface RegisterLocalAccountInput {
  readonly email: string;
  readonly username: string;
  readonly passwordHash: string;
  readonly tokenId: string;
  readonly tokenHash: string;
  readonly tokenExpiresAt: Date;
  /** Whether verifying the token needs the registration password (ADR-0123). */
  readonly requiresPassword: boolean;
  /** Hash of the requesting browser's Signup Browser Binding, if any. */
  readonly browserBindingHash?: string;
  readonly now: Date;
  /** Written in the same transaction as the account, or nowhere. */
  readonly emailDelivery?: QueueEmailDeliveryRequestInput;
  readonly legalAcceptance?: {
    readonly termsOfServiceVersion: string;
    readonly privacyPolicyVersion: string;
  };
}

export interface LoginIdentity {
  readonly userId: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly status: LocalAccountStatus;
}

/**
 * One User Account: registration, the login-identity lookup, and the current
 * status Bearer authorization checks.
 *
 * `register` creates the account, its Auth Identity, and its first
 * Verification Token as one durable step, and throws
 * `AuthIdentityConflictError` when the email or username is taken.
 */
export interface UserAccountRepositoryPort {
  register(input: RegisterLocalAccountInput): Promise<'queued' | 'suppressed'>;
  findLoginIdentityByEmail(email: string): Promise<LoginIdentity | undefined>;
  findLoginIdentityByUserId(userId: string): Promise<LoginIdentity | undefined>;
  /** Replaces the hash only if it still matches the credential login verified. */
  updatePasswordHash(input: {
    readonly userId: string;
    readonly expectedPasswordHash: string;
    readonly passwordHash: string;
    readonly now: Date;
  }): Promise<boolean>;
  findUserAccountStatus(
    userId: string,
  ): Promise<LocalAccountStatus | undefined>;
  findActiveUsername(userId: string): Promise<string | undefined>;
  legalAcceptanceStatus(
    userId: string,
    current: {
      readonly termsOfService: string;
      readonly privacyPolicy: string;
    },
  ): Promise<LegalAcceptanceStatus>;
  recordLegalAcceptances(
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
  >;
}

export const USER_ACCOUNT_REPOSITORY = Symbol('USER_ACCOUNT_REPOSITORY');
