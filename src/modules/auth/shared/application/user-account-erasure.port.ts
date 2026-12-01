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

export interface AccountInvitationErasure<Transaction> {
  lockInvitationRecipient(
    transaction: Transaction,
    email: string,
  ): Promise<void>;
  redactInvitationAuditLabels(
    transaction: Transaction,
    emails: readonly string[],
  ): Promise<number>;
  eraseAccountInvitations(
    transaction: Transaction,
    emails: readonly string[],
  ): Promise<number>;
}

export type ErasureStores = Readonly<Record<string, ErasureStoreStatus>>;

export type UserAccountErasureResult =
  | { readonly kind: 'not_found' | 'not_closed' }
  | {
      readonly kind: 'erased' | 'incomplete';
      readonly stores: ErasureStores;
    };

export interface EraseUserAccountPort {
  erase(userAccountId: string): Promise<UserAccountErasureResult>;
  close(): Promise<void>;
}

export interface UserAccountErasureStore {
  accountStatus(userAccountId: string): Promise<string | undefined>;
  eraseCredentials(userAccountId: string): Promise<ErasureStores>;
  eraseIdentity(userAccountId: string): Promise<ErasureStores>;
  close(): Promise<void>;
}
