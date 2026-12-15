export type UserIdentityInput = { readonly organizationId: string } & (
  | {
      readonly value: string;
      readonly generate?: never;
      /** The authenticated API key; enables the pre-admission failure budget. */
      readonly apiKeyId?: string;
      /** The Organization's `rate_limit_rpm`, the budget's window allowance. */
      readonly failureBudgetLimit?: number;
    }
  | { readonly value?: never; readonly generate: () => string }
);

export interface ResolvedUserIdentity {
  /** The End-User ID. */
  readonly userId: string;
  readonly organizationId: string;
  readonly scopes: readonly string[];
  readonly mode: 'declared_id' | 'signed_assertion';
  readonly generated?: true;
}

export interface UserIdentityResolverPort {
  resolve(input: UserIdentityInput): Promise<ResolvedUserIdentity>;
}

export const USER_IDENTITY_RESOLVER = Symbol('USER_IDENTITY_RESOLVER');
