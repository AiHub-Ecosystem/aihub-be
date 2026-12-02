import type {
  IdentityConfigAlgorithm,
  IdentityConfigPrecondition,
  IdentityConfigStatus,
  PublicJsonWebKeySet,
  StoredOrganizationIdentityConfig,
} from './organization-identity-config-repository.port';

export interface SetOrganizationIdentityConfigForOperatorInput {
  readonly requestId: string;
  readonly occurredAt: Date;
  readonly actorUsername: string;
  readonly organizationId: string;
  readonly issuer: string;
  readonly jwksUrl: string | null;
  readonly publicKeysJwks: PublicJsonWebKeySet | null;
  readonly allowedAlgorithms: readonly IdentityConfigAlgorithm[];
  readonly maxAssertionTtlSeconds: number;
  readonly sourceKind: 'url' | 'inline';
  readonly keyThumbprints: readonly string[];
  readonly status?: IdentityConfigStatus;
  readonly precondition?: IdentityConfigPrecondition;
}

export type SetOrganizationIdentityConfigForOperatorResult =
  | {
      readonly kind: 'saved' | 'unchanged';
      readonly config: StoredOrganizationIdentityConfig;
    }
  | { readonly kind: 'organization_not_found' }
  | { readonly kind: 'precondition_failed' }
  | { readonly kind: 'actor_invalid' };

export interface DisableOrganizationIdentityConfigForOperatorInput {
  readonly requestId: string;
  readonly occurredAt: Date;
  readonly actorUsername: string;
  readonly organizationId: string;
  readonly precondition?: IdentityConfigPrecondition;
}

export type DisableOrganizationIdentityConfigForOperatorResult =
  | {
      readonly kind: 'disabled' | 'already_disabled';
      readonly config: StoredOrganizationIdentityConfig;
    }
  | { readonly kind: 'config_not_found' }
  | { readonly kind: 'precondition_failed' }
  | { readonly kind: 'actor_invalid' };

/**
 * The operator's write path for an Organization identity configuration. It
 * takes an actor username instead of a membership, but shares the owner
 * route's validation, audit event, cache-version bump and JWKS invalidation
 * (#430).
 */
export interface OrganizationIdentityConfigOperatorPort {
  findByOrganizationId(
    organizationId: string,
  ): Promise<StoredOrganizationIdentityConfig | null>;
  setForOperator(
    input: SetOrganizationIdentityConfigForOperatorInput,
  ): Promise<SetOrganizationIdentityConfigForOperatorResult>;
  disableForOperator(
    input: DisableOrganizationIdentityConfigForOperatorInput,
  ): Promise<DisableOrganizationIdentityConfigForOperatorResult>;
  close(): Promise<void>;
}
