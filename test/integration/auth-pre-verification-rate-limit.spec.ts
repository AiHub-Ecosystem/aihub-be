import { AppModule } from '@/app.module';
import {
  ConfirmMfaEnrollmentResponseSchema,
  ReadMfaStatusResponseSchema,
} from '@/contracts/auth/mfa';
import { USER_ACCOUNT_REPOSITORY } from '@/modules/auth/accounts/application/user-account.port';
import { EnvelopeCipherError } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import { PASSWORD_HASHER } from '@/modules/auth/local-credentials/application/password-hasher.port';
import {
  AUTH_MFA_CIPHER,
  AUTH_MFA_REPOSITORY,
} from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import {
  hashMfaRecoveryCode,
  recoveryCodesVersion,
} from '@/modules/auth/mfa/application/mfa-policy';
import {
  AUTH_RATE_LIMITER,
  type AuthRateLimiterPort,
} from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import {
  type AuthRedisClient,
  RedisAuthRateLimiter,
} from '@/modules/auth/rate-limit/infrastructure/redis-auth-rate-limiter';
import { AUTH_CLOCK } from '@/modules/auth/shared/application/auth-clock';
import {
  AUTH_SECURITY_EVENT_RECORDER,
  type AuthSecurityEvent,
} from '@/modules/auth/shared/application/auth-security-event.port';
import { InMemoryAuthMfaAdapter } from '@/modules/auth/testing/in-memory/in-memory-auth-mfa.adapter';
import {
  createInMemoryAuthState,
  seedAccount,
} from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import { InMemoryRefreshSessionAdapter } from '@/modules/auth/testing/in-memory/in-memory-refresh-session.adapter';
import { InMemoryUserAccountAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-account.adapter';
import { InMemoryVerificationTokenAdapter } from '@/modules/auth/testing/in-memory/in-memory-verification-token.adapter';
import { InMemoryWebSessionAdapter } from '@/modules/auth/testing/in-memory/in-memory-web-session.adapter';
import {
  NO_USER_ACCESS_TOKEN_REVOCATIONS,
  verifiedUserAccessToken,
} from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';
import { USER_ACCESS_TOKEN_REVOCATION_RECORD } from '@/modules/auth/user-access-tokens/application/user-access-token-revocation-record.port';
import { VERIFICATION_TOKEN_REPOSITORY } from '@/modules/auth/verification/application/verification-token-repository.port';
import {
  USER_ACCESS_TOKEN_VERIFIER,
  type UserAccessTokenVerifierPort,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import { REFRESH_SESSION_REPOSITORY } from '@/modules/auth/web-sessions/application/refresh/refresh-session-repository.port';
import { WEB_SESSION_CLIENT_SECRET } from '@/modules/auth/web-sessions/application/web-session-client-secret.port';
import { WEB_SESSION_REPOSITORY } from '@/modules/auth/web-sessions/application/web-session-repository.port';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';
import { registerTestHttpApplication } from '../support/http/register-test-http-application';

const LOGIN = '/v1/auth/login';
const MFA_BEGIN = '/v1/auth/mfa/enrollment';
const MFA_CONFIRM = '/v1/auth/mfa/enrollment/confirm';
const MFA_REMOVE = '/v1/auth/mfa';
const SECRET = 'test-bff-secret';
const USER_ID = 'usr_01J00000000000000000000000';
const EMAIL = 'person@example.com';
const PASSWORD = 'correct horse battery';
const TOKEN = 'header.payload.signature';
const TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const TOTP_CODE = '287082';
const FACTOR_ID = 'mfa_01J00000000000000000000000';
const NOW = 59_000;
const END_USER_IP = '198.51.100.10';
const OTHER_END_USER_IP = '198.51.100.20';

const redisUnavailable: AuthRedisClient = {
  eval: async () => {
    throw new Error('Redis unavailable');
  },
  on: () => undefined,
  disconnect: () => undefined,
};

describe('auth pre-verification rate limits over HTTP with Redis unavailable', () => {
  let app: NestFastifyApplication;
  let limiter: RedisAuthRateLimiter;
  let now = NOW;
  let verifyPassword: jest.Mock<Promise<boolean>, [string, string]>;
  let decryptMfaSecret: jest.Mock<
    string,
    [string, string, { readonly userId: string; readonly factorId: string }]
  >;
  const state = createInMemoryAuthState();
  const securityEvents: AuthSecurityEvent[] = [];

  beforeAll(async () => {
    verifyPassword = jest.fn(
      async (password: string, _passwordHash: string) => password === PASSWORD,
    );
    decryptMfaSecret = jest.fn(
      (_keyId: string, ciphertext: string, _binding) => ciphertext,
    );
    const rateLimits: AuthRateLimiterPort = {
      check: (input) => limiter.check(input),
      consume: (input) => limiter.consume(input),
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(USER_ACCOUNT_REPOSITORY)
      .useValue(new InMemoryUserAccountAdapter(state))
      .overrideProvider(VERIFICATION_TOKEN_REPOSITORY)
      .useValue(new InMemoryVerificationTokenAdapter(state))
      .overrideProvider(WEB_SESSION_REPOSITORY)
      .useValue(new InMemoryWebSessionAdapter(state))
      .overrideProvider(REFRESH_SESSION_REPOSITORY)
      .useValue(new InMemoryRefreshSessionAdapter(state))
      .overrideProvider(AUTH_MFA_REPOSITORY)
      .useValue(new InMemoryAuthMfaAdapter(state))
      .overrideProvider(AUTH_MFA_CIPHER)
      .useValue({
        currentKeyId: 'memory',
        keyIds: ['memory'],
        encrypt: (plaintext: string) => ({
          keyId: 'memory',
          ciphertext: plaintext,
        }),
        decrypt: decryptMfaSecret,
      })
      .overrideProvider(WEB_SESSION_CLIENT_SECRET)
      .useValue({ resolve: () => SECRET })
      .overrideProvider(USER_ACCESS_TOKEN_VERIFIER)
      .useValue({
        verify: async (): ReturnType<UserAccessTokenVerifierPort['verify']> =>
          verifiedUserAccessToken(USER_ID, 'test-token'),
      })
      .overrideProvider(USER_ACCESS_TOKEN_REVOCATION_RECORD)
      .useValue(NO_USER_ACCESS_TOKEN_REVOCATIONS)
      .overrideProvider(PASSWORD_HASHER)
      .useValue({
        hash: async () => '$argon2id$fake',
        needsRehash: () => false,
        verify: verifyPassword,
      })
      .overrideProvider(AUTH_CLOCK)
      .useValue({ now: () => new Date(now) })
      .overrideProvider(AUTH_SECURITY_EVENT_RECORDER)
      .useValue({
        record: (event: AuthSecurityEvent) => securityEvents.push(event),
      })
      .overrideProvider(AUTH_RATE_LIMITER)
      .useValue(rateLimits)
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    registerTestHttpApplication(app);
    const fastify = app.getHttpAdapter().getInstance();
    await app.init();
    await fastify.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    now = NOW;
    state.reset();
    securityEvents.length = 0;
    limiter = new RedisAuthRateLimiter('', () => now, redisUnavailable);
    verifyPassword.mockClear();
    decryptMfaSecret.mockReset();
    decryptMfaSecret.mockImplementation((_keyId, ciphertext) => ciphertext);
    seedAccount(state, {
      userId: USER_ID,
      email: EMAIL,
      passwordHash: '$argon2id$fake',
    });
  });

  function login(email = EMAIL, password = PASSWORD) {
    return app.inject({
      method: 'POST',
      url: LOGIN,
      payload: { email, password },
    });
  }

  function mfa(
    method: 'POST' | 'DELETE',
    url: string,
    payload: Record<string, string>,
    headers: Record<string, string> = {},
  ) {
    return app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}`, ...headers },
      payload,
    });
  }

  function seedFactor(status: 'pending' | 'enabled') {
    state.mfaFactors.set(USER_ID, {
      factorId: FACTOR_ID,
      status,
      email: EMAIL,
      secret: TOTP_SECRET,
    });
  }

  it.each(['unknown-key', 'unreadable', 'malformed'] as const)(
    'fails closed on %s without spending credential limits',
    async (kind) => {
      seedFactor('enabled');
      decryptMfaSecret.mockImplementation(() => {
        throw new EnvelopeCipherError(kind, 'private ciphertext sentinel');
      });
      const requests = [
        () =>
          app.inject({
            method: 'POST',
            url: LOGIN,
            payload: { email: EMAIL, password: PASSWORD, mfa_code: TOTP_CODE },
          }),
        () =>
          app.inject({
            method: 'POST',
            url: '/v1/auth/web-sessions',
            headers: {
              'x-aihub-client-secret': SECRET,
              'x-aihub-end-user-ip': END_USER_IP,
            },
            payload: { email: EMAIL, password: PASSWORD, mfa_code: TOTP_CODE },
          }),
        () => mfa('DELETE', MFA_REMOVE, { code: TOTP_CODE }),
        () =>
          mfa('POST', '/v1/auth/mfa/recovery-codes/regenerate', {
            password: PASSWORD,
            code: TOTP_CODE,
            recovery_codes_version: recoveryCodesVersion(FACTOR_ID, 0n),
          }),
        () => {
          seedFactor('pending');
          return mfa('POST', MFA_CONFIRM, { code: TOTP_CODE });
        },
      ];
      for (const request of requests) {
        for (let attempt = 0; attempt < 6; attempt += 1) {
          const response = await request();
          expect(response.statusCode).toBe(503);
          expect(response.json()).toMatchObject({
            error: { code: 'AUTH_MFA_UNAVAILABLE', retryable: true },
          });
          expect(response.body).not.toContain('private ciphertext sentinel');
          expect(response.body).not.toContain(TOTP_SECRET);
        }
      }
      expect(state.webSessions.size).toBe(0);
      expect(state.refreshTokens.size).toBe(0);
    },
  );

  it.each(['refresh', 'web'] as const)(
    'creates exactly one %s session using a Recovery Code without decrypting the seed',
    async (sessionKind) => {
      seedFactor('enabled');
      decryptMfaSecret.mockImplementation(() => {
        throw new EnvelopeCipherError('unknown-key', 'seed unavailable');
      });
      const recoveryCode = 'ABCD-EFGH-IJKL-MNOP';
      state.recoveryCodes.set(
        USER_ID,
        new Set([hashMfaRecoveryCode(recoveryCode)]),
      );
      const request = () =>
        app.inject({
          method: 'POST',
          url: sessionKind === 'refresh' ? LOGIN : '/v1/auth/web-sessions',
          headers:
            sessionKind === 'web'
              ? {
                  'x-aihub-client-secret': SECRET,
                  'x-aihub-end-user-ip': END_USER_IP,
                }
              : {},
          payload: {
            email: EMAIL,
            password: PASSWORD,
            mfa_code: recoveryCode.toLowerCase().replaceAll('-', ''),
          },
        });
      const responses = await Promise.all([request(), request()]);
      expect(
        responses
          .map((response) => response.statusCode)
          .sort((left, right) => left - right),
      ).toEqual([sessionKind === 'refresh' ? 200 : 201, 401]);
      expect(decryptMfaSecret).not.toHaveBeenCalled();
      expect(state.recoveryCodes.get(USER_ID)?.size).toBe(0);
      expect(state.webSessions.size + state.refreshTokens.size).toBe(1);
    },
  );

  it('replaces the signed-in account code set only once for the same version', async () => {
    const unauthenticated = await app.inject({
      method: 'GET',
      url: MFA_REMOVE,
    });
    expect(unauthenticated.statusCode).toBe(401);
    const readStatus = (headers: Record<string, string> = {}) =>
      app.inject({
        method: 'GET',
        url: MFA_REMOVE,
        headers: { authorization: `Bearer ${TOKEN}`, ...headers },
      });
    expect(
      (await readStatus({ 'x-aihub-client-secret': SECRET })).statusCode,
    ).toBe(503);
    seedFactor('pending');
    const pending = await readStatus({
      'x-aihub-client-secret': SECRET,
      'x-aihub-end-user-ip': END_USER_IP,
    });
    expect(pending.statusCode).toBe(200);
    expect(
      Value.Parse(ReadMfaStatusResponseSchema, pending.json()).data,
    ).toEqual({
      enabled: false,
      recovery_codes_remaining: 0,
    });

    seedFactor('enabled');
    const initial = await readStatus();
    expect(Value.Check(ReadMfaStatusResponseSchema, initial.json())).toBe(true);
    const { data: status } = Value.Parse(
      ReadMfaStatusResponseSchema,
      initial.json(),
    );
    if (!status.enabled) throw new Error('expected an enabled factor');
    const version = status.recovery_codes_version;
    expect(initial.headers['cache-control']).toBe('no-store');
    expect(status.recovery_codes_remaining).toBe(0);
    const regenerate = (code: string, recoveryCodesVersion: string) =>
      mfa('POST', '/v1/auth/mfa/recovery-codes/regenerate', {
        password: PASSWORD,
        code,
        recovery_codes_version: recoveryCodesVersion,
      });
    expect((await regenerate('000000', version)).statusCode).toBe(401);
    const results = await Promise.all([
      regenerate(TOTP_CODE, version),
      regenerate(TOTP_CODE, version),
    ]);
    expect(
      results
        .map((response) => response.statusCode)
        .sort((left, right) => left - right),
    ).toEqual([200, 409]);
    const success = results.find((response) => response.statusCode === 200);
    if (success === undefined)
      throw new Error('expected a successful replacement');
    expect(success.headers['cache-control']).toBe('no-store');
    expect(
      Value.Parse(ConfirmMfaEnrollmentResponseSchema, success.json()).data
        .recovery_codes,
    ).toHaveLength(8);
    const stale = results.find((response) => response.statusCode === 409);
    // The loser presents the TOTP step the winner's commit consumed, so it is
    // answered as a retry of that same replacement rather than a superseded tab.
    expect(stale?.json()).toMatchObject({
      error: { code: 'AUTH_RECOVERY_CODES_ALREADY_REGENERATED' },
    });

    const { data: after } = Value.Parse(
      ReadMfaStatusResponseSchema,
      (await readStatus()).json(),
    );
    if (!after.enabled) throw new Error('expected an enabled factor');
    expect(after.recovery_codes_remaining).toBe(8);
    expect(after.recovery_codes_version).not.toBe(version);
    expect(
      (await regenerate(TOTP_CODE, after.recovery_codes_version)).statusCode,
    ).toBe(401);
    expect(state.emailDeliveryRequests).toEqual([
      expect.objectContaining({
        kind: 'mfa_recovery_codes_regenerated_notification',
        payload: { email: EMAIL },
      }),
    ]);
    expect(securityEvents).toEqual([
      {
        event: 'recovery_codes_regenerated',
        userAccountId: USER_ID,
        occurredAt: new Date(NOW),
      },
    ]);
  });

  async function failFiveTimes(request: () => Promise<{ statusCode: number }>) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await request()).statusCode).toBe(401);
    }
  }

  it('refuses a correct login before password verification after five failures and returns Retry-After', async () => {
    await failFiveTimes(() => login(EMAIL, 'wrong password'));
    const verificationsBeforeLockout = verifyPassword.mock.calls.length;

    const blocked = await login();

    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBe('900');
    expect(blocked.json()).toMatchObject({
      error: { retry_after_ms: 15 * 60_000 },
    });
    expect(verifyPassword).toHaveBeenCalledTimes(verificationsBeforeLockout);
  });

  it('uses the shared IP budget to block a different account before password verification', async () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      expect(
        (await login(`unknown${attempt}@example.com`, 'wrong password'))
          .statusCode,
      ).toBe(401);
    }
    const verificationsBeforeLockout = verifyPassword.mock.calls.length;

    const blocked = await login();

    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBe('300');
    expect(verifyPassword).toHaveBeenCalledTimes(verificationsBeforeLockout);
  });

  it('returns the longer retry when both login budgets are exhausted', async () => {
    now += 60_000;
    await failFiveTimes(() => login(EMAIL, 'wrong password'));
    now += 9 * 60_000;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      expect(
        (await login(`unknown${attempt}@example.com`, 'wrong password'))
          .statusCode,
      ).toBe(401);
    }

    const blocked = await login();

    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBe('360');
    expect(blocked.json()).toMatchObject({
      error: { retry_after_ms: 6 * 60_000 },
    });
  });

  it('does not spend login budget for successful password proof that still needs MFA', async () => {
    seedFactor('enabled');

    for (let attempt = 0; attempt < 6; attempt += 1) {
      expect((await login()).statusCode).toBe(202);
    }
    expect(verifyPassword).toHaveBeenCalledTimes(6);
  });

  it('pre-checks MFA enrollment password before verification', async () => {
    await failFiveTimes(() =>
      mfa('POST', MFA_BEGIN, { password: 'wrong password' }),
    );
    const verificationsBeforeLockout = verifyPassword.mock.calls.length;

    const blocked = await mfa('POST', MFA_BEGIN, { password: PASSWORD });

    expect(blocked.statusCode).toBe(429);
    expect(verifyPassword).toHaveBeenCalledTimes(verificationsBeforeLockout);
  });

  it('pre-checks enrollment confirmation before decrypting and verifying TOTP', async () => {
    seedFactor('pending');
    await failFiveTimes(() => mfa('POST', MFA_CONFIRM, { code: '000000' }));
    const decryptionsBeforeLockout = decryptMfaSecret.mock.calls.length;

    const blocked = await mfa('POST', MFA_CONFIRM, { code: TOTP_CODE });

    expect(blocked.statusCode).toBe(429);
    expect(decryptMfaSecret).toHaveBeenCalledTimes(decryptionsBeforeLockout);
  });

  it('pre-checks MFA removal password before verification', async () => {
    seedFactor('enabled');
    await failFiveTimes(() =>
      mfa('DELETE', MFA_REMOVE, { password: 'wrong password' }),
    );
    const verificationsBeforeLockout = verifyPassword.mock.calls.length;

    const blocked = await mfa('DELETE', MFA_REMOVE, { password: PASSWORD });

    expect(blocked.statusCode).toBe(429);
    expect(verifyPassword).toHaveBeenCalledTimes(verificationsBeforeLockout);
  });

  it('pre-checks TOTP removal before decrypting and verifying the factor', async () => {
    seedFactor('enabled');
    await failFiveTimes(() => mfa('DELETE', MFA_REMOVE, { code: '000000' }));
    const decryptionsBeforeLockout = decryptMfaSecret.mock.calls.length;

    const blocked = await mfa('DELETE', MFA_REMOVE, { code: TOTP_CODE });

    expect(blocked.statusCode).toBe(429);
    expect(decryptMfaSecret).toHaveBeenCalledTimes(decryptionsBeforeLockout);
  });

  it('uses forwarded IP only after BFF authentication and ignores it for direct Bearer calls', async () => {
    seedFactor('pending');
    await failFiveTimes(() => mfa('POST', MFA_CONFIRM, { code: '000000' }));

    const forgedForwardedIp = await mfa(
      'POST',
      MFA_CONFIRM,
      { code: TOTP_CODE },
      { 'x-aihub-end-user-ip': OTHER_END_USER_IP },
    );
    expect(forgedForwardedIp.statusCode).toBe(429);

    state.reset();
    seedAccount(state, {
      userId: USER_ID,
      email: EMAIL,
      passwordHash: '$argon2id$fake',
    });
    seedFactor('pending');
    const bffHeaders = {
      'x-aihub-client-secret': SECRET,
      'x-aihub-end-user-ip': END_USER_IP,
    };
    await failFiveTimes(() =>
      mfa('POST', MFA_CONFIRM, { code: '000000' }, bffHeaders),
    );

    const otherEndUser = await mfa(
      'POST',
      MFA_CONFIRM,
      { code: '000000' },
      {
        'x-aihub-client-secret': SECRET,
        'x-aihub-end-user-ip': OTHER_END_USER_IP,
      },
    );
    expect(otherEndUser.statusCode).toBe(401);
  });

  it('fails closed for an authenticated BFF without a valid end-user IP', async () => {
    seedFactor('pending');

    const response = await mfa(
      'POST',
      MFA_CONFIRM,
      { code: '000000' },
      { 'x-aihub-client-secret': SECRET, 'x-aihub-end-user-ip': 'not-an-ip' },
    );

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: { code: 'AUTH_WEB_SESSION_UNAVAILABLE' },
    });
    expect(decryptMfaSecret).not.toHaveBeenCalled();
  });

  function webLogin(password: string, ip: string) {
    return app.inject({
      method: 'POST',
      url: '/v1/auth/web-sessions',
      headers: {
        'x-aihub-client-secret': SECRET,
        'x-aihub-end-user-ip': ip,
      },
      payload: { email: EMAIL, password },
    });
  }

  async function failTwentyTimesFromDistinctAddresses() {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      expect(
        (await webLogin('wrong password', `198.51.100.${attempt + 1}`))
          .statusCode,
      ).toBe(401);
    }
  }

  it('delays a correct login after twenty failures from distinct addresses instead of refusing it', async () => {
    await failTwentyTimesFromDistinctAddresses();

    // real-timer-ok: the delay under test is elapsed real time in the response.
    const startedAt = Date.now();
    const response = await webLogin(PASSWORD, '198.51.101.1');

    expect(response.statusCode).toBe(201);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(700);
  });

  it('delays a wrong login after twenty failures from distinct addresses and still answers generically', async () => {
    await failTwentyTimesFromDistinctAddresses();

    // real-timer-ok: the delay under test is elapsed real time in the response.
    const startedAt = Date.now();
    const response = await webLogin('wrong password', '198.51.101.2');

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      error: { code: 'AUTH_CREDENTIALS_INVALID' },
    });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(700);
  });
});
