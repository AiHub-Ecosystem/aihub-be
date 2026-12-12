import { generateKeyPairSync } from 'node:crypto';

import { seedAccount } from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import {
  type LocalAuthTestContext,
  USER_ID,
  createLocalAuthTestContext,
} from '@/modules/auth/testing/local-auth.controller.spec-support';
import { USER_ACCESS_VERIFICATION_ADMISSION_LIMITS } from '@/modules/auth/web-sessions/application/access-token/user-access-verification-admission';
import { JoseUserAccessTokenService } from '@/modules/auth/web-sessions/infrastructure/jose-user-access-token.service';

const KEY_ID = 'aihub-user-access-2026-12';
const CONFIG = {
  keyId: KEY_ID,
  issuer: 'https://api.test.aihub.example.com',
  audience: 'aihub-test',
  expiresInSeconds: 900,
  clockSkewSeconds: 60,
} as const;
const ATTACKER = '203.0.113.7';
const NEIGHBOUR = '198.51.100.20';

function rsaPrivateKeyPem(): string {
  return generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ format: 'pem', type: 'pkcs8' })
    .toString();
}

describe('Pre-verification admission for User Access JWTs at the HTTP boundary', () => {
  let c: LocalAuthTestContext;
  let verifierStarts = 0;
  let validToken: string;
  let forgedToken: string;

  beforeAll(async () => {
    const service = new JoseUserAccessTokenService({
      ...CONFIG,
      privateKeyPem: rsaPrivateKeyPem(),
    });
    // Same alg, same configured kid, a different key: a well-formed RS256 token
    // whose signature only the cryptographic check can refuse.
    const forger = new JoseUserAccessTokenService({
      ...CONFIG,
      privateKeyPem: rsaPrivateKeyPem(),
    });
    validToken = (await service.issue(USER_ID)).token;
    forgedToken = (await forger.issue(USER_ID)).token;
    c = await createLocalAuthTestContext({
      verify: (token) => {
        verifierStarts += 1;
        return service.verify(token);
      },
    });
  });

  afterAll(async () => {
    await c.app.close();
  });

  beforeEach(() => {
    c.reset();
    seedAccount(c.state, {
      userId: USER_ID,
      email: 'one@example.com',
      username: 'account_one',
      passwordHash: '$argon2id$fake',
    });
  });

  function readProfile(token: string, remoteAddress: string) {
    return c.app.inject({
      method: 'GET',
      url: '/v1/me',
      remoteAddress,
      headers: { authorization: `Bearer ${token}` },
    });
  }

  it('charges forged RS256 tokens before verification and stops verifying them once the address is exhausted', async () => {
    const budget =
      USER_ACCESS_VERIFICATION_ADMISSION_LIMITS.attemptsPerCallerGroup;
    verifierStarts = 0;

    for (let attempt = 0; attempt < budget; attempt += 1) {
      const response = await readProfile(forgedToken, ATTACKER);
      expect(response.statusCode).toBe(401);
    }
    expect(verifierStarts).toBe(budget);

    const refused = await readProfile(forgedToken, ATTACKER);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({
      error: { code: 'RATE_LIMITED', retryable: true },
    });
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(refused.body).not.toContain(forgedToken.split('.')[2]);

    // Refused before verification: even a valid token from that address waits.
    expect((await readProfile(validToken, ATTACKER)).statusCode).toBe(429);
    expect(verifierStarts).toBe(budget);

    expect((await readProfile(validToken, NEIGHBOUR)).statusCode).toBe(200);

    c.clock.now += USER_ACCESS_VERIFICATION_ADMISSION_LIMITS.windowMs;
    expect((await readProfile(validToken, ATTACKER)).statusCode).toBe(200);
  });
});
