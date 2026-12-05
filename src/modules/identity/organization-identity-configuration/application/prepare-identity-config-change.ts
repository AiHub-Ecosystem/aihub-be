import { invalidRequest } from '@/common/errors/invalid-request';
import {
  IDENTITY_CONFIG_ALGORITHMS,
  isSafeJwksUrl,
  parsePublicJsonWebKeySet,
} from '@/modules/identity/organization-identity-configuration/domain/organization-identity-config';
import {
  invalidJwks,
  unsafeJwksUrl,
} from '@/modules/identity/shared/application/jwks-errors';
import type { JwksKeyProviderPort } from '@/modules/identity/user-assertions/application/jwks-key-provider.port';
import { jsonWebKeyThumbprint } from './jwk-thumbprint';
import type {
  IdentityConfigAlgorithm,
  PublicJsonWebKeySet,
} from './organization-identity-config-repository.port';

export const DEFAULT_MAX_ASSERTION_TTL_SECONDS = 300;

export interface IdentityConfigChangeInput {
  readonly organizationId: string;
  readonly issuer: string;
  readonly jwksUrl?: string | null;
  readonly publicKeysJwks?: unknown;
  readonly allowedAlgorithms?: readonly IdentityConfigAlgorithm[];
  readonly maxAssertionTtlSeconds?: number;
  /** The owner route refuses inline keys; the operator CLI provisions them. */
  readonly allowInlineKeys?: boolean;
}

export interface PreparedIdentityConfigChange {
  readonly issuer: string;
  readonly jwksUrl: string | null;
  readonly publicKeysJwks: PublicJsonWebKeySet | null;
  readonly allowedAlgorithms: readonly IdentityConfigAlgorithm[];
  readonly maxAssertionTtlSeconds: number;
  readonly sourceKind: 'url' | 'inline';
  readonly keyThumbprints: readonly string[];
}

/**
 * The one validation and key-thumbprint path every identity-configuration
 * write uses, so the owner route and the operator CLI cannot disagree on what
 * a valid configuration is (#430).
 */
export async function prepareIdentityConfigChange(
  input: IdentityConfigChangeInput,
  keys: Pick<JwksKeyProviderPort, 'validateRemote'>,
): Promise<PreparedIdentityConfigChange> {
  const issuer = input.issuer.trim();
  const jwksUrl =
    typeof input.jwksUrl === 'string' ? input.jwksUrl.trim() : null;
  const publicKeysJwks =
    input.publicKeysJwks === undefined || input.publicKeysJwks === null
      ? null
      : parsePublicJsonWebKeySet(input.publicKeysJwks);
  const allowedAlgorithms = input.allowedAlgorithms ?? [
    ...IDENTITY_CONFIG_ALGORITHMS,
  ];
  const maxAssertionTtlSeconds =
    input.maxAssertionTtlSeconds ?? DEFAULT_MAX_ASSERTION_TTL_SECONDS;
  const hasInlineSource =
    input.publicKeysJwks !== undefined && input.publicKeysJwks !== null;

  if (
    issuer.length === 0 ||
    // Bytes, not characters: the issuer's unique btree index refuses an
    // entry past 2,704 bytes, and 2,048 multibyte characters exceed it.
    Buffer.byteLength(issuer, 'utf8') > 2_048 ||
    (jwksUrl === null) === !hasInlineSource ||
    (jwksUrl !== null && jwksUrl.length === 0) ||
    allowedAlgorithms.length === 0 ||
    new Set(allowedAlgorithms).size !== allowedAlgorithms.length ||
    allowedAlgorithms.some(
      (algorithm) => !IDENTITY_CONFIG_ALGORITHMS.includes(algorithm),
    ) ||
    !Number.isInteger(maxAssertionTtlSeconds) ||
    maxAssertionTtlSeconds < 1 ||
    maxAssertionTtlSeconds > 3_600
  ) {
    throw invalidRequest();
  }

  if (jwksUrl !== null && !isSafeJwksUrl(jwksUrl)) {
    throw unsafeJwksUrl();
  }
  if (hasInlineSource && publicKeysJwks === undefined) {
    throw invalidJwks();
  }
  if (hasInlineSource && input.allowInlineKeys !== true) {
    throw invalidJwks();
  }

  // Every key the configuration will trust gets an RFC 7638 thumbprint in
  // the audit event, so swapping keys under the same issuer leaves a record
  // of which keys were trusted when (ADR-0049, #447). A key the supported
  // algorithms cannot thumbprint cannot be recorded, so it is refused.
  const trustedJwks =
    jwksUrl !== null
      ? await keys.validateRemote({
          organizationId: input.organizationId,
          url: jwksUrl,
        })
      : (publicKeysJwks ?? { keys: [] });
  if (jwksUrl !== null) {
    let issuerOrigin: string;
    try {
      issuerOrigin = new URL(issuer).origin;
    } catch {
      throw invalidJwks();
    }
    if (issuerOrigin !== new URL(jwksUrl).origin) {
      throw invalidJwks();
    }
  }
  const keyThumbprints: string[] = [];
  for (const key of trustedJwks.keys) {
    const thumbprint = jsonWebKeyThumbprint(key);
    if (thumbprint === undefined) {
      throw invalidJwks();
    }
    keyThumbprints.push(thumbprint);
  }

  return {
    issuer,
    jwksUrl,
    publicKeysJwks: publicKeysJwks ?? null,
    allowedAlgorithms,
    maxAssertionTtlSeconds,
    sourceKind: jwksUrl === null ? 'inline' : 'url',
    keyThumbprints,
  };
}
