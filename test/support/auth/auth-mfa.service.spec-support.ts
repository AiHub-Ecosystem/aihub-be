import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import { EnvelopeCipherError } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { PasswordHasherPort } from '@/modules/auth/local-credentials/application/password-hasher.port';
import type { AuthMfaCipherPort } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import { AuthMfaService } from '@/modules/auth/mfa/application/auth-mfa.service';
import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import type { AuthSecurityEventRecorderPort } from '@/modules/auth/shared/application/auth-security-event.port';
import { InMemoryAuthMfaAdapter } from '@/modules/auth/testing/in-memory/in-memory-auth-mfa.adapter';
import {
  createInMemoryAuthState,
  seedAccount,
} from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import { InMemoryUserAccountAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-account.adapter';

export const USER_ID = 'usr_01J00000000000000000000000';
export const EMAIL = 'person@example.com';
export const NOW = new Date(59_000);
export const RFC_TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
export const FACTOR_ID = 'mfa_01J00000000000000000000000';
export const OTHER_USER_ID = 'usr_01J00000000000000000000001';
export const OTHER_EMAIL = 'other@example.com';

export class FakeClock {
  now(): Date {
    return new Date(NOW);
  }
}

export class FakeCipher implements AuthMfaCipherPort {
  readonly currentKeyId = 'memory';
  readonly keyIds = ['memory'];
  private readonly failingKeyIds: ReadonlySet<string>;

  constructor(failingKeyIds: readonly string[] = []) {
    this.failingKeyIds = new Set(failingKeyIds);
  }

  encrypt(plaintext: string) {
    return {
      keyId: 'memory',
      ciphertext: `sealed:${Buffer.from(plaintext).toString('base64url')}`,
    };
  }

  decrypt(keyId: string, ciphertext: string): string {
    if (this.failingKeyIds.has(keyId)) {
      throw new EnvelopeCipherError(
        'unknown-key',
        'Auth MFA ciphertext is invalid',
      );
    }
    return Buffer.from(
      ciphertext.slice('sealed:'.length),
      'base64url',
    ).toString();
  }
}

export class FakeHasher implements PasswordHasherPort {
  async hash(password: string): Promise<string> {
    return `hash:${password}`;
  }

  needsRehash(): boolean {
    return false;
  }

  async verify(password: string, passwordHash: string): Promise<boolean> {
    return passwordHash === `hash:${password}`;
  }
}

export class FakeLimiter implements AuthRateLimiterPort {
  readonly calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];

  async check() {
    return { allowed: true };
  }

  async consume(input: Parameters<AuthRateLimiterPort['consume']>[0]) {
    this.calls.push(input);
    return { allowed: true };
  }
}

export function harness(
  options: {
    readonly cipher?: AuthMfaCipherPort;
    readonly securityEvents?: AuthSecurityEventRecorderPort;
  } = {},
) {
  const state = createInMemoryAuthState();
  seedAccount(state, {
    userId: USER_ID,
    email: EMAIL,
    username: 'person_01',
    passwordHash: 'hash:correct password',
  });
  const limiter = new FakeLimiter();
  const securityEvents = options.securityEvents ?? { record: jest.fn() };
  const repository = new InMemoryAuthMfaAdapter(state);
  const service = new AuthMfaService(
    repository,
    options.cipher ?? new FakeCipher(),
    new InMemoryUserAccountAdapter(state),
    new FakeHasher(),
    limiter,
    prefixedIdGenerator('mfa_'),
    new FakeClock(),
    securityEvents,
  );
  return { service, state, limiter, securityEvents, repository };
}
