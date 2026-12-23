import type { OrganizationIdentityConfig } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import type {
  JwksCacheEntry,
  JwksCachePort,
  JwksCachePublication,
  JwksCacheSnapshot,
  JwksRefreshLock,
} from '@/modules/identity/user-assertions/application/jwks-cache.port';

function testRsaModulus(bitLength: number, fill = 0): string {
  const bytes = Buffer.alloc(Math.ceil(bitLength / 8), fill);
  bytes[0] = 1 << ((bitLength - 1) % 8);
  return bytes.toString('base64url');
}

export const TEST_RSA_1024_MODULUS = testRsaModulus(1_024);
export const TEST_RSA_2047_MODULUS = testRsaModulus(2_047, 0xff);
export const TEST_RSA_2048_MODULUS = testRsaModulus(2_048);
export const TEST_RSA_2048_MODULUS_ALT = testRsaModulus(2_048, 1);

export const jwks = {
  keys: [
    {
      kty: 'RSA',
      n: TEST_RSA_2048_MODULUS,
      e: 'AQAB',
      alg: 'RS256',
      kid: 'rsa-1',
    },
  ],
};

export const remoteConfig: OrganizationIdentityConfig = {
  organizationId: 'org_acme',
  issuer: 'https://acme.edu',
  jwksUrl: 'https://id.acme.edu/.well-known/jwks.json',
  publicKeysJwks: null,
  allowedAlgorithms: ['RS256'],
  maxAssertionTtlSeconds: 300,
  status: 'active',
};

export class FakeCache implements JwksCachePort {
  entry: JwksCacheEntry | undefined;
  freshUntilElapsed: number | undefined;
  generation = '0';
  readonly versions = new Map<string, JwksCacheEntry>();
  lock: JwksRefreshLock = {
    acquired: true,
    available: true,
    ownerToken: 'owner-1',
  };
  setCount = 0;

  getJwks(
    _organizationId: string,
    configVersion: string,
  ): Promise<JwksCacheSnapshot> {
    const entry =
      this.versions.get(`${configVersion}:${this.generation}`) ??
      (this.generation === '0' && configVersion === '1'
        ? this.entry
        : undefined);
    return Promise.resolve(
      entry === undefined
        ? { generation: this.generation }
        : {
            generation: this.generation,
            entry,
            ...(this.freshUntilElapsed === undefined
              ? {}
              : { freshUntilElapsed: this.freshUntilElapsed }),
          },
    );
  }

  setJwks(
    _organizationId: string,
    configVersion: string,
    generation: string,
    entry: JwksCacheEntry,
    publication?: JwksCachePublication,
  ): Promise<boolean> {
    if (
      publication !== undefined &&
      publication.ownerToken !== this.lock.ownerToken
    ) {
      return Promise.resolve(false);
    }
    this.versions.set(`${configVersion}:${generation}`, entry);
    this.entry = entry;
    this.setCount += 1;
    return Promise.resolve(true);
  }

  tryAcquireRefresh(): Promise<JwksRefreshLock> {
    return Promise.resolve(this.lock);
  }

  deleteJwks(_organizationId: string, configVersion: string): Promise<void> {
    this.versions.delete(`${configVersion}:${this.generation}`);
    this.generation = (BigInt(this.generation) + 1n).toString();
    this.entry = undefined;
    return Promise.resolve();
  }
}

export function deferred<T>() {
  let resolve: (value: T | PromiseLike<T>) => void = () => undefined;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

export function gatedJwksFetch() {
  const started = deferred<void>();
  const gate = deferred<void>();
  return {
    started: started.promise,
    release: gate.resolve,
    fetch: async () => {
      started.resolve();
      await gate.promise;
      return new Response(JSON.stringify(jwks));
    },
  };
}

export async function resolveDuringFetch<T>(
  fetch: ReturnType<typeof gatedJwksFetch>,
  first: () => Promise<T>,
  second: () => Promise<T>,
): Promise<[T, T]> {
  const firstResult = first();
  await fetch.started;
  const secondResult = second();
  fetch.release();
  return Promise.all([firstResult, secondResult]);
}

export function publicLookup(address = '8.8.8.8') {
  const family = address.includes(':') ? 6 : 4;
  return () => ({
    resolve4: async () => (family === 4 ? [address] : []),
    resolve6: async () => (family === 6 ? [address] : []),
    cancel: jest.fn(),
  });
}

export function configWithUrl(jwksUrl: string): OrganizationIdentityConfig {
  return { ...remoteConfig, jwksUrl };
}

export function expectThrows(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('expected action to throw');
}
