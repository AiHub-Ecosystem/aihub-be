import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import {
  type InMemoryAccount,
  seedAccount,
} from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import {
  EMAIL,
  USER_ID,
  createLocalAuthTestContext,
  createLocalAuthTestSuite,
} from '@/modules/auth/testing/local-auth.controller.spec-support';
import type { DpopGuardPolicy } from '@/modules/auth/web-sessions/application/access-token/user-access-token-dpop.port';

const RequestIdEnvelopeSchema = Type.Object({
  error: Type.Object({ request_id: Type.String({ pattern: '^req_' }) }),
});

const CLIENT_SECRET = 'test-bff-client-secret';
const END_USER_IP = '203.0.113.7';

describe('local auth HTTP boundary - passwords and reset', () => {
  const suite = createLocalAuthTestSuite(
    undefined,
    undefined,
    undefined,
    CLIENT_SECRET,
  );

  function account(): InMemoryAccount {
    const stored = suite.context.state.accounts.get(USER_ID);
    if (stored === undefined) {
      throw new Error('the account was never seeded');
    }
    return stored;
  }

  async function openResetToken(): Promise<string> {
    const now = new Date();
    const issued = suite.context.passwordResetTokenIssuer.issue(now);
    await suite.context.passwordResetTokens.issuePasswordResetToken({
      email: EMAIL,
      tokenId: issued.id,
      tokenHash: issued.hash,
      tokenExpiresAt: issued.expiresAt,
      now,
    });
    return issued.raw;
  }

  function cookieOf(response: { headers: Record<string, unknown> }): string {
    const setCookie = response.headers['set-cookie'];
    if (setCookie === undefined) {
      throw new Error('the response set no refresh cookie');
    }
    const cookie: unknown = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    if (typeof cookie !== 'string') {
      throw new Error('the response refresh cookie was not a string');
    }
    return cookie.split(';', 1)[0] ?? '';
  }

  const passwordBoundaryRequests = [
    {
      name: 'register',
      url: '/v1/auth/register',
      body: { email: EMAIL, username: 'person_01' },
      validStatus: 201,
    },
    {
      name: 'login',
      url: '/v1/auth/login',
      body: { email: EMAIL },
      validStatus: 200,
    },
    {
      name: 'reset-password',
      url: '/v1/auth/reset-password',
      body: {},
      validStatus: 204,
    },
  ];

  const createPasswordBoundaryCases = (lengths: readonly number[]) =>
    passwordBoundaryRequests.flatMap((request) =>
      lengths.flatMap((length) =>
        ['a', '😀'].map((character) => ({
          request,
          length,
          password: character.repeat(length),
        })),
      ),
    );

  const validPasswordBoundaryCases = createPasswordBoundaryCases([12, 128]);
  const invalidPasswordBoundaryCases = createPasswordBoundaryCases([11, 129]);

  it.each(validPasswordBoundaryCases)(
    '$request.name accepts a $length-code-point password',
    async ({ request, password }) => {
      if (request.name !== 'register') {
        suite.seedActiveAccount();
      }
      const body = {
        ...request.body,
        ...(request.name === 'reset-password'
          ? { token: await openResetToken() }
          : {}),
        password,
      };

      const response = await suite.context.app.inject({
        method: 'POST',
        url: request.url,
        headers: { 'content-type': 'application/json' },
        payload: body,
      });

      expect(response.statusCode).toBe(request.validStatus);
    },
  );

  it.each(invalidPasswordBoundaryCases)(
    '$request.name rejects a $length-code-point password generically',
    async ({ request, password }) => {
      const response = await suite.context.app.inject({
        method: 'POST',
        url: request.url,
        headers: { 'content-type': 'application/json' },
        payload: { ...request.body, password },
      });

      expect(response.statusCode).toBe(400);
      const body = response.json<unknown>();
      expect(body).toMatchObject({
        error: {
          code: 'INVALID_REQUEST',
          message: 'Request failed validation',
          retryable: false,
        },
      });
      expect(Value.Check(RequestIdEnvelopeSchema, body)).toBe(true);
    },
  );

  it('keeps an identity conflict distinct from an invalid password length', async () => {
    suite.seedActiveAccount();

    const conflict = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      headers: { 'content-type': 'application/json' },
      payload: {
        email: EMAIL,
        username: 'person_01',
        password: 'a'.repeat(12),
      },
    });
    const invalid = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      headers: { 'content-type': 'application/json' },
      payload: {
        email: EMAIL,
        username: 'person_01',
        password: 'a'.repeat(11),
      },
    });

    expect([conflict.statusCode, invalid.statusCode]).toEqual([409, 400]);
    expect(conflict.json<unknown>()).toMatchObject({
      error: { code: 'AUTH_IDENTITY_UNAVAILABLE' },
    });
    expect(invalid.json<unknown>()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(suite.context.state.accounts.size).toBe(1);
  });

  it('keeps malformed input generic', async () => {
    const malformed = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL },
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json<unknown>()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(suite.context.state.accounts.size).toBe(0);
    expect(suite.context.state.emailDeliveryRequests).toHaveLength(0);
  });

  it.each(['/v1/auth/register', '/v1/auth/login'])(
    'refuses a NUL character in %s as invalid input, not a server error',
    async (url) => {
      const response = await suite.context.app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          email: 'a\u0000b@example.com',
          username: 'nul_probe',
          password: 'correct horse battery staple',
        }),
      });

      expect(response.statusCode).toBe(400);
      expect(response.json<unknown>()).toMatchObject({
        error: { code: 'INVALID_REQUEST' },
      });
      expect(suite.context.state.accounts.size).toBe(0);
    },
  );

  it('returns the generic invalid-token error over HTTP', async () => {
    const response = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/verify-email',
      headers: { 'content-type': 'application/json' },
      payload: { token: 'invalid-token' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<unknown>()).toMatchObject({
      error: {
        code: 'AUTH_VERIFICATION_TOKEN_INVALID',
        message: 'Verification token is invalid',
      },
    });
  });

  it('resets the password with a bodyless no-store response and clears refresh state', async () => {
    suite.seedActiveAccount();
    const token = await openResetToken();

    const response = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/reset-password',
      headers: { 'content-type': 'application/json' },
      payload: {
        token,
        password: 'new password that works',
      },
    });

    expect(response.statusCode).toBe(204);
    expect(response.payload).toBe('');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(String(response.headers['set-cookie'])).toContain('Max-Age=0');
    expect(suite.context.securityEvents.events).toMatchObject([
      { event: 'password_reset_completed', userAccountId: USER_ID },
    ]);
  });

  it('changes the password and revokes every existing refresh session', async () => {
    suite.context.hasher.verifyByHash = true;
    seedAccount(suite.context.state, {
      userId: USER_ID,
      email: EMAIL,
      passwordHash: await suite.context.hasher.hash('old password'),
    });
    const token = await openResetToken();

    const firstLogin = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'old password' },
    });
    const secondLogin = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'old password' },
    });
    expect(firstLogin.statusCode).toBe(200);
    expect(secondLogin.statusCode).toBe(200);
    const firstCookie = cookieOf(firstLogin);
    const secondCookie = cookieOf(secondLogin);

    const reset = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/reset-password',
      headers: { 'content-type': 'application/json' },
      payload: { token, password: 'new password that works' },
    });
    expect(reset.statusCode).toBe(204);

    const oldPassword = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'old password' },
    });
    expect(oldPassword.statusCode).toBe(401);

    const newPassword = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'new password that works' },
    });
    expect(newPassword.statusCode).toBe(200);

    const firstRefresh = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: firstCookie },
    });
    const secondRefresh = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: secondCookie },
    });
    expect(firstRefresh.statusCode).toBe(401);
    expect(secondRefresh.statusCode).toBe(401);
  });

  it('rate-limits a BFF password-change failure against the authenticated end-user IP', async () => {
    suite.seedActiveAccount();
    suite.context.hasher.result = false;
    suite.context.accessTokenIssuer.lastSession = {
      kind: 'refresh',
      id: 'rfs_01J00000000000000000000001',
    };

    const response = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/change-password',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer valid.user.access',
        'x-aihub-client-secret': CLIENT_SECRET,
        'x-aihub-end-user-ip': END_USER_IP,
      },
      payload: {
        current_password: 'wrong password',
        new_password: 'new password that works',
      },
    });

    expect(response.statusCode).toBe(401);
    expect(
      suite.context.limiter.calls.some(
        (call) => call.scope === 'login_ip' && call.key === END_USER_IP,
      ),
    ).toBe(true);
  });

  it('ignores a forwarded end-user IP from direct password-change callers', async () => {
    suite.seedActiveAccount();
    suite.context.hasher.result = false;
    suite.context.accessTokenIssuer.lastSession = {
      kind: 'refresh',
      id: 'rfs_01J00000000000000000000001',
    };

    const response = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/change-password',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer valid.user.access',
        'x-aihub-end-user-ip': END_USER_IP,
      },
      payload: {
        current_password: 'wrong password',
        new_password: 'new password that works',
      },
    });

    expect(response.statusCode).toBe(401);
    expect(
      suite.context.limiter.calls.some(
        (call) => call.scope === 'login_ip' && call.key === END_USER_IP,
      ),
    ).toBe(false);
  });

  it('changes the password, preserves the current refresh family, and queues a safe notice', async () => {
    suite.context.hasher.verifyByHash = true;
    seedAccount(suite.context.state, {
      userId: USER_ID,
      email: EMAIL,
      passwordHash: await suite.context.hasher.hash('old password'),
    });
    const firstLogin = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'old password' },
    });
    const currentLogin = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'old password' },
    });
    expect(firstLogin.statusCode).toBe(200);
    expect(currentLogin.statusCode).toBe(200);
    const currentFamily = suite.context.accessTokenIssuer.lastSession;
    expect(currentFamily?.kind).toBe('refresh');
    const otherFamilyId = [...suite.context.state.refreshTokens.values()].find(
      (token) => token.familyId !== currentFamily?.id,
    )?.familyId;
    expect(otherFamilyId).toBeDefined();
    suite.context.state.webSessions.set('hash:web-other', {
      sessionId: 'wss_01J00000000000000000000001',
      userId: USER_ID,
      tokenHash: 'hash:web-other',
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      lastRenewedAt: new Date(),
      revokedAt: undefined,
    });

    const response = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/change-password',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer valid.user.access',
      },
      payload: {
        current_password: 'old password',
        new_password: 'new password that works',
      },
    });

    expect(response.statusCode).toBe(204);
    expect(response.payload).toBe('');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(account().passwordHash).toBe(
      await suite.context.hasher.hash('new password that works'),
    );
    expect(
      [...suite.context.state.refreshTokens.values()]
        .filter((token) => token.familyId === currentFamily?.id)
        .every((token) => token.revokedAt === undefined),
    ).toBe(true);
    expect(
      [...suite.context.state.refreshTokens.values()]
        .filter((token) => token.familyId === otherFamilyId)
        .every((token) => token.revokedAt !== undefined),
    ).toBe(true);
    expect(
      suite.context.state.webSessions.get('hash:web-other')?.revokedAt,
    ).toBeInstanceOf(Date);
    expect(suite.context.state.emailDeliveryRequests).toHaveLength(1);
    expect(suite.context.state.emailDeliveryRequests[0]).toMatchObject({
      kind: 'password_changed_notification',
      payload: { email: EMAIL },
    });
    expect(
      suite.context.state.emailDeliveryRequests[0]?.createdAt,
    ).toBeInstanceOf(Date);
    expect(
      JSON.stringify(suite.context.state.emailDeliveryRequests),
    ).not.toContain('old password');
    expect(
      JSON.stringify(suite.context.state.emailDeliveryRequests),
    ).not.toContain('new password that works');
  });

  it('preserves the current Web Session and revokes every Refresh Token Family', async () => {
    suite.context.hasher.verifyByHash = true;
    seedAccount(suite.context.state, {
      userId: USER_ID,
      email: EMAIL,
      passwordHash: await suite.context.hasher.hash('old password'),
    });
    const login = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'old password' },
    });
    expect(login.statusCode).toBe(200);
    suite.context.accessTokenIssuer.lastSession = {
      kind: 'web',
      id: 'wss_01J00000000000000000000001',
    };
    for (const sessionId of [
      'wss_01J00000000000000000000001',
      'wss_01J00000000000000000000002',
    ]) {
      suite.context.state.webSessions.set(sessionId, {
        sessionId,
        userId: USER_ID,
        tokenHash: `hash:${sessionId}`,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        lastRenewedAt: new Date(),
        revokedAt: undefined,
      });
    }

    const response = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/change-password',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer valid.user.access',
      },
      payload: {
        current_password: 'old password',
        new_password: 'new password that works',
      },
    });

    expect(response.statusCode).toBe(204);
    expect(
      suite.context.state.webSessions.get('wss_01J00000000000000000000001')
        ?.revokedAt,
    ).toBeUndefined();
    expect(
      suite.context.state.webSessions.get('wss_01J00000000000000000000002')
        ?.revokedAt,
    ).toBeInstanceOf(Date);
    expect(
      [...suite.context.state.refreshTokens.values()].every(
        (token) => token.revokedAt !== undefined,
      ),
    ).toBe(true);
  });

  it('rejects a wrong current password generically without changing account or sessions', async () => {
    suite.context.hasher.verifyByHash = true;
    seedAccount(suite.context.state, {
      userId: USER_ID,
      email: EMAIL,
      passwordHash: await suite.context.hasher.hash('old password'),
    });
    const beforeHash = account().passwordHash;
    suite.context.accessTokenIssuer.lastSession = {
      kind: 'refresh',
      id: 'rfs_01J00000000000000000000001',
    };
    const response = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/change-password',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer valid.user.access',
      },
      payload: {
        current_password: 'wrong password',
        new_password: 'new password that works',
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: {
        code: 'AUTH_CREDENTIALS_INVALID',
        message: 'Email or password is invalid',
      },
    });
    expect(account().passwordHash).toBe(beforeHash);
    expect(suite.context.state.emailDeliveryRequests).toHaveLength(0);
    expect(suite.context.limiter.calls.map(({ scope }) => scope)).toEqual(
      expect.arrayContaining(['login_ip', 'login_email']),
    );
  });

  it('maps a replayed reset token to the public invalid-token error', async () => {
    suite.seedActiveAccount();
    const token = await openResetToken();
    const payload = {
      method: 'POST' as const,
      url: '/v1/auth/reset-password',
      headers: { 'content-type': 'application/json' },
    };

    const first = await suite.context.app.inject({
      ...payload,
      payload: { token, password: 'new password that works' },
    });
    expect(first.statusCode).toBe(204);

    const replay = await suite.context.app.inject({
      ...payload,
      payload: { token, password: 'another password here' },
    });
    expect(replay.statusCode).toBe(400);
    expect(replay.json<unknown>()).toMatchObject({
      error: { code: 'AUTH_PASSWORD_RESET_TOKEN_INVALID' },
    });
  });

  it('enforces the exported DPoP policy in the LocalCredentialsModule HTTP boundary', async () => {
    const policy: DpopGuardPolicy = {
      mode: 'enforce',
      verifier: { verify: async () => undefined },
    };
    const enforced = await createLocalAuthTestContext(
      undefined,
      undefined,
      undefined,
      CLIENT_SECRET,
      undefined,
      policy,
    );
    const passwordHash = await enforced.hasher.hash('old password');
    seedAccount(enforced.state, {
      userId: USER_ID,
      email: EMAIL,
      username: 'person_01',
      passwordHash,
    });
    enforced.accessTokenIssuer.lastSession = {
      kind: 'web',
      id: 'wss_01J00000000000000000000000',
    };

    try {
      const response = await enforced.app.inject({
        method: 'POST',
        url: '/v1/auth/change-password',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ey.fake.access',
        },
        payload: {
          current_password: 'old password',
          new_password: 'new password that works',
        },
      });

      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toBe('DPoP algs="ES256"');
      expect(enforced.state.accounts.get(USER_ID)?.passwordHash).toBe(
        passwordHash,
      );
    } finally {
      await enforced.app.close();
    }
  });

  // keep helper referenced
  void account;
});
