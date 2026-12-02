import type { MfaSessionProof } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import type { ClosingAccountMembershipRelease } from '@/modules/auth/shared/application/user-account-closure.port';

export interface CloseOwnAccountSession {
  readonly userId: string;
  readonly sessionId: string;
  readonly proofKeyJkt: string;
}

export interface CloseOwnAccountInput extends CloseOwnAccountSession {
  readonly currentPassword: string;
  readonly mfaCode?: string;
  readonly ip: string;
  readonly requestId: string;
}

export interface CloseOwnAccountTransactionInput
  extends CloseOwnAccountSession {
  readonly passwordHash: string;
  readonly mfaProof?: MfaSessionProof;
  readonly requestId: string;
  readonly now: () => Date;
}

export type CloseOwnAccountTransactionResult =
  | { readonly kind: 'closed' | 'invalid_session' | 'invalid_proof' }
  | Extract<ClosingAccountMembershipRelease, { readonly kind: 'sole_owner' }>;

export interface CloseOwnAccountStore {
  hasLiveSession(session: CloseOwnAccountSession, now: Date): Promise<boolean>;
  close(
    input: CloseOwnAccountTransactionInput,
  ): Promise<CloseOwnAccountTransactionResult>;
}

export interface CloseOwnAccountPort {
  close(input: CloseOwnAccountInput): Promise<'erased' | 'incomplete'>;
}

export const CLOSE_OWN_ACCOUNT = Symbol('CLOSE_OWN_ACCOUNT');
export const CLOSE_OWN_ACCOUNT_STORE = Symbol('CLOSE_OWN_ACCOUNT_STORE');
