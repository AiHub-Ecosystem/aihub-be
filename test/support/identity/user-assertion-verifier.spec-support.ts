import {
  type JWK,
  SignJWT,
  compactVerify,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  importJWK,
} from 'jose';

import { isRecord } from '@/common/is-record';
import { getMetrics } from '@/common/observability/metrics/metrics';
import type { OrganizationIdentityConfig } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import type {
  PublicJsonWebKey,
  PublicJsonWebKeySet,
} from '@/modules/identity/shared/domain/organization-identity-config';
import type { JwksKeyProviderPort } from '@/modules/identity/user-assertions/application/jwks-key-provider.port';
import type {
  UserAssertionCryptoPort,
  UserAssertionProtectedHeader,
} from '@/modules/identity/user-assertions/application/user-assertion-crypto.port';
import type { UserAssertionReplayMarkerPort } from '@/modules/identity/user-assertions/application/user-assertion-replay-marker.port';
import { UserAssertionVerifier } from '@/modules/identity/user-assertions/application/user-assertion-verifier';
import { JoseUserAssertionCrypto } from '@/modules/identity/user-assertions/infrastructure/jose-user-assertion-crypto';

export const NOW = 1_700_000_000;

/** The real Jose crypto, for specs that verify genuine signed assertions. */
export function joseUserAssertionCrypto(): UserAssertionCryptoPort {
  return new JoseUserAssertionCrypto();
}

export async function rejectedAuthCount(): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith('aihub_rejected_total{reason="auth"} '),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

export function toJwk(key: PublicJsonWebKey): JWK {
  if (
    key['kty'] === 'RSA' &&
    typeof key['n'] === 'string' &&
    typeof key['e'] === 'string'
  ) {
    return { kty: 'RSA', n: key['n'], e: key['e'] };
  }

  throw new Error('test key is invalid');
}

export class TestUserAssertionCrypto implements UserAssertionCryptoPort {
  decodeHeader(signedAssertion: string): UserAssertionProtectedHeader {
    const header = decodeProtectedHeader(signedAssertion);
    return { alg: header.alg, kid: header.kid };
  }

  async verify(input: {
    readonly signedAssertion: string;
    readonly key: PublicJsonWebKey;
    readonly algorithm: 'RS256' | 'ES256';
  }): Promise<Readonly<Record<string, unknown>>> {
    const result = await compactVerify(
      input.signedAssertion,
      await importJWK(toJwk(input.key), input.algorithm),
      { algorithms: [input.algorithm] },
    );
    const payload: unknown = JSON.parse(
      Buffer.from(result.payload).toString('utf8'),
    );
    if (!isRecord(payload)) {
      throw new Error('test payload is invalid');
    }
    return payload;
  }
}

export const config: OrganizationIdentityConfig = {
  organizationId: 'org_acme',
  issuer: 'https://acme.edu',
  jwksUrl: null,
  publicKeysJwks: null,
  allowedAlgorithms: ['RS256'] as const,
  maxAssertionTtlSeconds: 300,
  status: 'active' as const,
};

export class FakeKeyProvider implements JwksKeyProviderPort {
  readonly calls: boolean[] = [];

  constructor(
    private readonly initial: { keys: readonly Record<string, unknown>[] },
    private readonly refreshed = initial,
  ) {}

  resolve(input: { forceRefresh?: boolean }) {
    this.calls.push(input.forceRefresh === true);
    return Promise.resolve(
      input.forceRefresh === true ? this.refreshed : this.initial,
    );
  }

  validateRemote(_input: {
    readonly organizationId: string;
    readonly url: string;
  }): Promise<PublicJsonWebKeySet> {
    return Promise.resolve({ keys: [] });
  }
}

export async function rsaFixture(kid = 'rsa-1') {
  const { privateKey, publicKey } = await generateKeyPair('RS256', {
    extractable: true,
  });
  const jwk = await exportJWK(publicKey);
  return {
    privateKey,
    jwks: { keys: [{ ...jwk, alg: 'RS256', kid }] },
  };
}

export async function token(
  privateKey: unknown,
  options: {
    readonly kid?: string;
    readonly issuer?: string;
    readonly audience?: string | string[];
    readonly subject?: string;
    readonly issuedAt?: number;
    readonly expiration?: number;
    readonly jti?: string;
  } = {},
): Promise<string> {
  const header = {
    alg: 'RS256' as const,
    ...(options.kid === undefined ? {} : { kid: options.kid }),
  };
  const builder = new SignJWT({})
    .setProtectedHeader(header)
    .setIssuer(options.issuer ?? config.issuer)
    .setAudience(options.audience ?? 'aihub')
    .setSubject(options.subject ?? 'user_123')
    .setIssuedAt(options.issuedAt ?? NOW - 10)
    .setExpirationTime(options.expiration ?? NOW + 100);

  if (options.jti !== undefined) {
    builder.setJti(options.jti);
  }

  return builder.sign(privateKey as never);
}

/** A compact JWS whose header is checked before any key or signature is. */
export function unsignedAssertion(header: Record<string, unknown>): string {
  const part = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part(header)}.${part({})}.c2ln`;
}

/** Flips the first signature character, so the key resolves but cannot verify. */
export function tamperedSignature(assertion: string): string {
  const [header, payload, signature = ''] = assertion.split('.');
  return `${header}.${payload}.${
    signature[0] === 'a' ? 'b' : 'a'
  }${signature.slice(1)}`;
}

export function verifier(
  provider: JwksKeyProviderPort,
  activeConfig: OrganizationIdentityConfig = {
    ...config,
    publicKeysJwks: null,
  },
  runtimeScope: 'production' | 'sandbox' = 'production',
  replayMarkers: UserAssertionReplayMarkerPort = {
    currentTimeSeconds: async () => NOW,
    reserve: async () => true,
  },
  now: () => number = () => NOW,
) {
  const subject = new UserAssertionVerifier(
    provider,
    new TestUserAssertionCrypto(),
    replayMarkers,
    now,
    runtimeScope,
  );
  return {
    verify: (input: {
      readonly signedAssertion: string;
      readonly organizationId: string;
    }) => subject.verify({ ...input, config: activeConfig }),
  };
}
