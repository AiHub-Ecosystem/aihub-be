export type ErasureStoreStatus =
  | 'erased'
  | 'already absent'
  | 'in progress'
  | 'failed';

export interface AccountErasureSubject {
  readonly id: string;
  readonly username: string;
  readonly canonicalEmails: readonly string[];
  readonly placeholder: string;
}

export interface AccountOrganizationErasure<Transaction> {
  findInvitationCredentials(
    this: void,
    transaction: Transaction,
    invitationIds: readonly string[],
  ): Promise<readonly InvitationErasureCredential[]>;
  lockInvitationRecipient(
    transaction: Transaction,
    email: string,
  ): Promise<void>;
  redactAccountAudit(
    transaction: Transaction,
    emails: readonly string[],
    userAccountId: string,
  ): Promise<number>;
  eraseAccountInvitations(
    transaction: Transaction,
    emails: readonly string[],
  ): Promise<number>;
}

export interface InvitationErasureCredential {
  readonly id: string;
  readonly email: string;
  readonly invitedBy: string;
}

export type CredentialErasureStores = Readonly<
  Record<
    | 'user_mfa_factors'
    | 'user_mfa_recovery_codes'
    | 'refresh_tokens'
    | 'web_sessions'
    | 'email_verification_tokens'
    | 'password_reset_tokens',
    ErasureStoreStatus
  >
>;

export type IdentityErasureStores = Readonly<
  Record<
    | 'email_delivery_requests'
    | 'organization_audit_labels'
    | 'organization_invitations'
    | 'auth_identities'
    | 'user_accounts',
    ErasureStoreStatus
  >
>;

export type UserAccountErasureStores = CredentialErasureStores &
  IdentityErasureStores & { readonly avatar: ErasureStoreStatus };

export type EraseAccountAvatar = (
  userAccountId: string,
) => Promise<ErasureStoreStatus>;

export type UserAccountErasureResult =
  | { readonly kind: 'not_found' | 'not_closed' }
  | {
      readonly kind: 'erased' | 'incomplete';
      readonly stores: UserAccountErasureStores;
    };

export interface EraseUserAccountPort {
  erase(userAccountId: string): Promise<UserAccountErasureResult>;
  close(): Promise<void>;
}

export const ERASE_USER_ACCOUNT = Symbol('ERASE_USER_ACCOUNT');

export interface UserAccountErasureStore {
  accountStatus(userAccountId: string): Promise<string | undefined>;
  beginWorkflow(userAccountId: string): Promise<void>;
  eraseCredentials(userAccountId: string): Promise<CredentialErasureStores>;
  eraseIdentity(userAccountId: string): Promise<IdentityErasureStores>;
  recordWorkflow(
    userAccountId: string,
    stores: UserAccountErasureStores,
  ): Promise<void>;
  close(): Promise<void>;
}
