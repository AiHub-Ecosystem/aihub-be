import { Value } from '@sinclair/typebox/value';

import {
  LoginResponseSchema,
  MfaRequiredResponseSchema,
} from '@/contracts/auth/local-auth';
import type { InMemoryAccount } from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import {
  EMAIL,
  USER_ID,
  createLocalAuthTestSuite,
} from '@/modules/auth/testing/local-auth.controller.spec-support';

describe('local auth HTTP boundary - sessions, login, and refresh', () => {
  const suite = createLocalAuthTestSuite();

  function account(): InMemoryAccount {
    const stored = suite.context.state.accounts.get(USER_ID);
    if (stored === undefined) {
      throw new Error('the account was never seeded');
    }
    return stored;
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

  it('logs in through the real HTTP stack with a narrow no-store response', async () => {
    suite.seedActiveAccount();
    const response = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: {
        email: ' Person@Example.com ',
        password: '  exact password  ',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = Value.Parse(LoginResponseSchema, response.json<unknown>());
    expect(body.data).toEqual({
      access_token: 'ey.fake.access',
      token_type: 'Bearer',
      expires_in: 900,
    });
    expect(body.meta.request_id).toMatch(/^req_/);
    expect(suite.context.securityEvents.events).toMatchObject([
      { event: 'login_succeeded', userAccountId: USER_ID },
    ]);
    const setCookie = response.headers['set-cookie'];
    expect(Array.isArray(setCookie) ? setCookie : [setCookie]).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^__Host-aihub_refresh=.+; Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Strict$/,
        ),
      ]),
    );
  });

  it('sends the aggregate-only jittered Retry-After before password verification', async () => {
    suite.context.limiter.blockedKeys.add('auth_argon2_prefix:198.51.100.0');
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    const verify = jest.spyOn(suite.context.hasher, 'verify');
    try {
      const response = await suite.context.app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: '198.51.100.10',
        payload: { email: EMAIL, password: 'correct horse battery' },
      });
      expect(response.statusCode).toBe(429);
      expect(response.headers['retry-after']).toBe('48');
      expect(response.json<unknown>()).toMatchObject({
        error: { code: 'RATE_LIMITED', retry_after_ms: 48_000 },
      });
      expect(verify).not.toHaveBeenCalled();
    } finally {
      random.mockRestore();
      verify.mockRestore();
    }
  });

  it('returns MFA_REQUIRED without setting a refresh cookie or creating a session', async () => {
    suite.seedActiveAccount();
    suite.context.mfa.loginResult = { kind: 'required' };

    const response = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'correct horse battery' },
    });

    expect(response.statusCode).toBe(202);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(
      Value.Parse(MfaRequiredResponseSchema, response.json<unknown>()).data,
    ).toEqual({ status: 'MFA_REQUIRED' });
    expect(suite.context.state.refreshTokens.size).toBe(0);
  });

  it('keeps unknown and inactive login failures generic', async () => {
    suite.context.hasher.result = false;

    const unknown = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: 'nobody@example.com', password: 'wrong password' },
    });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json<unknown>()).toMatchObject({
      error: { code: 'AUTH_CREDENTIALS_INVALID' },
    });
    expect(unknown.payload).not.toContain('nobody@example.com');

    suite.seedActiveAccount();
    const pending = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'correct horse battery' },
    });
    expect(pending.statusCode).toBe(401);
    expect(pending.payload).not.toContain('pending_verification');
    expect(suite.context.securityEvents.events).toMatchObject([
      { event: 'login_failed' },
      { event: 'login_failed' },
    ]);
    expect(JSON.stringify(suite.context.securityEvents.events)).not.toContain(
      'nobody@example.com',
    );
    expect(JSON.stringify(suite.context.securityEvents.events)).not.toContain(
      'wrong password',
    );
  });
  it('does not report a login failure when the rate limit rejects first', async () => {
    suite.context.limiter.allowed = false;
    const response = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'wrong password' },
    });

    expect(response.statusCode).toBe(429);
    expect(suite.context.securityEvents.events).toHaveLength(0);
  });

  it('rejects extra login fields at the boundary', async () => {
    const response = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: {
        email: EMAIL,
        password: 'correct horse battery',
        remember_me: true,
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
  });

  it('rotates the refresh cookie and converges a replay inside the grace window', async () => {
    suite.seedActiveAccount();
    const login = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'correct password' },
    });
    const loginCookie = cookieOf(login);

    const refresh = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: {
        cookie: loginCookie,
        'content-type': 'application/json',
      },
      payload: {},
    });

    expect(refresh.statusCode).toBe(200);
    expect(refresh.headers['cache-control']).toBe('no-store');
    const body = Value.Parse(LoginResponseSchema, refresh.json<unknown>());
    expect(body.data).toEqual({
      access_token: 'ey.fake.access',
      token_type: 'Bearer',
      expires_in: 900,
    });
    expect(body.meta.request_id).toMatch(/^req_/);
    const rotatedCookie = cookieOf(refresh);
    expect(rotatedCookie).not.toBe(loginCookie);

    // The client saw neither response: it retries the token it presented.
    const retry = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: loginCookie },
    });
    expect(retry.statusCode).toBe(200);
    const retriedCookie = cookieOf(retry);
    expect(retriedCookie).not.toBe(loginCookie);
    expect(retriedCookie).not.toBe(rotatedCookie);
    expect(
      suite.context.securityEvents.events.filter(
        (event) => event.event === 'refresh_grace_reuse',
      ),
    ).toEqual([
      expect.objectContaining({
        event: 'refresh_grace_reuse',
        userAccountId: USER_ID,
      }),
    ]);

    // Age the replayed token past the window; the next replay is real reuse.
    const rawToken = loginCookie.slice(loginCookie.indexOf('=') + 1);
    const tokenHash = suite.context.refreshTokenIssuer.hash(rawToken);
    const stored = suite.context.state.refreshTokens.get(tokenHash);
    if (stored === undefined) {
      throw new Error('the login refresh token was never stored');
    }
    suite.context.state.refreshTokens.set(tokenHash, {
      ...stored,
      usedAt: new Date(Date.now() - 60_000),
    });
    const replay = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: loginCookie },
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json<unknown>()).toMatchObject({
      error: { code: 'AUTH_REFRESH_TOKEN_INVALID' },
    });
    expect(String(replay.headers['set-cookie'])).toContain('Max-Age=0');

    const successorAfterReuse = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: retriedCookie },
    });
    expect(successorAfterReuse.statusCode).toBe(401);
    const reuseEvents = suite.context.securityEvents.events.filter(
      (event) => event.event === 'refresh_reuse',
    );
    expect(reuseEvents).toHaveLength(2);
    expect(reuseEvents).toMatchObject([
      { userAccountId: USER_ID },
      { userAccountId: USER_ID },
    ]);
  });

  it('serializes concurrent refresh attempts so the family keeps one live token', async () => {
    suite.seedActiveAccount();
    const login = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'correct password' },
    });
    const loginCookie = cookieOf(login);

    const [first, second] = await Promise.all([
      suite.context.app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        headers: { cookie: loginCookie },
      }),
      suite.context.app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        headers: { cookie: loginCookie },
      }),
    ]);

    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    const live = [...suite.context.state.refreshTokens.values()].filter(
      (token) => token.usedAt === undefined && token.revokedAt === undefined,
    );
    expect(live).toHaveLength(1);
    expect(
      suite.context.securityEvents.events.filter(
        (event) => event.event === 'refresh_grace_reuse',
      ),
    ).toHaveLength(1);
  });

  it('rejects an expired or disabled refresh session over HTTP', async () => {
    suite.seedActiveAccount();
    const login = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'correct password' },
    });
    const loginCookie = cookieOf(login);
    const rawToken = loginCookie.slice(loginCookie.indexOf('=') + 1);
    const tokenHash = suite.context.refreshTokenIssuer.hash(rawToken);
    const stored = suite.context.state.refreshTokens.get(tokenHash);
    if (stored === undefined) {
      throw new Error('refresh session was not persisted');
    }
    suite.context.state.refreshTokens.set(tokenHash, {
      ...stored,
      expiresAt: new Date(0),
    });

    const expired = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: loginCookie },
    });
    expect(expired.statusCode).toBe(401);

    const activeLogin = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'correct password' },
    });
    const activeCookie = cookieOf(activeLogin);
    account().status = 'disabled';

    const disabled = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: activeCookie },
    });
    expect(disabled.statusCode).toBe(401);
  });

  it('fails closed without a cookie when durable session persistence fails', async () => {
    suite.seedActiveAccount();
    suite.context.refreshSessions.failCreateRefreshSession = true;
    const response = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'correct password' },
    });
    suite.context.refreshSessions.failCreateRefreshSession = false;

    expect(response.statusCode).toBe(500);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.payload).not.toContain('ey.fake.access');
    expect(suite.context.state.refreshTokens.size).toBe(0);
  });

  it('logs out idempotently and only revokes the selected login family', async () => {
    suite.seedActiveAccount();
    const first = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'correct password' },
    });
    const second = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'correct password' },
    });
    const firstCookie = cookieOf(first);
    const secondCookie = cookieOf(second);

    const logout = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { cookie: firstCookie },
    });
    expect(logout.statusCode).toBe(204);
    expect(logout.payload).toBe('');
    expect(logout.headers['cache-control']).toBe('no-store');
    expect(String(logout.headers['set-cookie'])).toContain('Max-Age=0');

    const firstAfterLogout = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: firstCookie },
    });
    expect(firstAfterLogout.statusCode).toBe(401);

    const secondAfterLogout = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: secondCookie },
    });
    expect(secondAfterLogout.statusCode).toBe(200);

    const logoutAgain = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
    });
    expect(logoutAgain.statusCode).toBe(204);
    expect(logoutAgain.payload).toBe('');
  });

  it('refuses to clear a presented refresh cookie when another cookie arrives', async () => {
    suite.seedActiveAccount();
    const login = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'correct password' },
    });
    const refreshCookie = cookieOf(login);

    const logout = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { cookie: `${refreshCookie}; unrelated=1` },
    });

    // Refusing is the safe direction: a `204` that cleared the cookie without
    // revoking the family would claim the user was signed out.
    expect(logout.statusCode).toBe(400);
    expect(logout.json<unknown>()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(logout.headers['set-cookie']).toBeUndefined();
    const stillUsable = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: refreshCookie },
    });
    expect(stillUsable.statusCode).toBe(200);
  });

  it('rejects alternate refresh sources and non-empty bodies', async () => {
    const alternate = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh?query_value=alternate',
    });
    expect(alternate.statusCode).toBe(401);
    expect(alternate.json<unknown>()).toMatchObject({
      error: { code: 'AUTH_REFRESH_TOKEN_INVALID' },
    });

    const body = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { 'content-type': 'application/json' },
      payload: { token: 'alternate' },
    });
    expect(body.statusCode).toBe(400);
    expect(body.json<unknown>()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });

    suite.seedActiveAccount();
    const login = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'correct password' },
    });
    const validCookie = cookieOf(login);

    const extraCookie = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: `${validCookie}; unrelated=value` },
    });
    expect(extraCookie.statusCode).toBe(401);
    expect(extraCookie.json<unknown>()).toMatchObject({
      error: { code: 'AUTH_REFRESH_TOKEN_INVALID' },
    });

    const authorization = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: {
        cookie: validCookie,
        authorization: 'Bearer alternate',
      },
    });
    expect(authorization.statusCode).toBe(401);

    const duplicateCookie = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: `${validCookie}; ${validCookie}` },
    });
    expect(duplicateCookie.statusCode).toBe(401);

    const spacedDuplicate = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: {
        cookie: `${validCookie.replace('=', ' =')}; ${validCookie}`,
      },
    });
    expect(spacedDuplicate.statusCode).toBe(401);
  });

  it('clears a rotated cookie when access-token issuance fails after commit', async () => {
    suite.seedActiveAccount();
    const login = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: EMAIL, password: 'correct password' },
    });
    const loginCookie = cookieOf(login);

    suite.context.accessTokenIssuer.fail = true;
    const failed = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: loginCookie },
    });
    suite.context.accessTokenIssuer.fail = false;

    expect(failed.statusCode).toBe(500);
    expect(String(failed.headers['set-cookie'])).toContain('Max-Age=0');
    expect(failed.payload).not.toContain('access token issuer unavailable');
    expect(
      [...suite.context.state.refreshTokens.values()].every(
        (token) => token.revokedAt !== undefined,
      ),
    ).toBe(true);

    const retry = await suite.context.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { cookie: loginCookie },
    });
    expect(retry.statusCode).toBe(401);
  });

  void account;
});
