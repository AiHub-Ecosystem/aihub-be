import { fakeFastifyRequest } from '@/modules/auth/testing/request-stub.spec-support';

import {
  SESSION_LIFETIME_MS,
  WEB_SESSION_POLICY,
} from '@/modules/auth/web-sessions/application/web-session-policy';
import { CryptoRefreshToken } from '@/modules/auth/web-sessions/infrastructure/crypto-refresh-token';
import {
  REFRESH_COOKIE_MAX_AGE_SECONDS,
  REFRESH_COOKIE_NAME,
  hasAlternateRefreshSource,
  refreshCookieFrom,
} from '@/modules/auth/web-sessions/presentation/refresh-cookie';

const single = fakeFastifyRequest({
  cookieHeader: `${REFRESH_COOKIE_NAME}=token-a`,
  cookies: { [REFRESH_COOKIE_NAME]: 'token-a' },
});

const duplicated = fakeFastifyRequest({
  cookieHeader: `${REFRESH_COOKIE_NAME}=token-a; ${REFRESH_COOKIE_NAME}=planted`,
  cookies: { [REFRESH_COOKIE_NAME]: 'token-a' },
});

describe('the 30-day session lifetime', () => {
  it('is one value for the Web Session, the Refresh Token and the cookie', () => {
    expect(REFRESH_COOKIE_MAX_AGE_SECONDS * 1000).toBe(SESSION_LIFETIME_MS);
    expect(WEB_SESSION_POLICY.ttlMs).toBe(SESSION_LIFETIME_MS);
    expect(
      new CryptoRefreshToken().issue(new Date(0)).expiresAt.getTime(),
    ).toBe(SESSION_LIFETIME_MS);
  });
});

describe('refreshCookieFrom', () => {
  it('reads the one refresh cookie', () => {
    expect(refreshCookieFrom(single)).toBe('token-a');
  });

  it('reads nothing when the header carries the refresh cookie twice', () => {
    expect(refreshCookieFrom(duplicated)).toBeUndefined();
  });

  it('reads nothing from an empty refresh cookie', () => {
    expect(
      refreshCookieFrom(
        fakeFastifyRequest({
          cookieHeader: `${REFRESH_COOKIE_NAME}=`,
          cookies: { [REFRESH_COOKIE_NAME]: '' },
        }),
      ),
    ).toBeUndefined();
  });
});

describe('hasAlternateRefreshSource', () => {
  it('is false for a request carrying only the refresh cookie', () => {
    expect(hasAlternateRefreshSource(single)).toBe(false);
  });

  it.each([
    ['a duplicated refresh cookie', duplicated],
    [
      'another cookie',
      fakeFastifyRequest({
        cookieHeader: `${REFRESH_COOKIE_NAME}=token-a; other=1`,
        cookies: { [REFRESH_COOKIE_NAME]: 'token-a', other: '1' },
      }),
    ],
    [
      'an Authorization header',
      fakeFastifyRequest({ authorization: 'Bearer token-a' }),
    ],
    [
      'a query value',
      fakeFastifyRequest({ query: { refresh_token: 'token-a' } }),
    ],
  ])('is true for %s', (_label, candidate) => {
    expect(hasAlternateRefreshSource(candidate)).toBe(true);
  });
});
