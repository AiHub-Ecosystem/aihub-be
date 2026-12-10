import { invalidUserAccessToken } from '@/modules/auth/shared/application/local-auth-errors';
import type { DpopMode } from '@/modules/auth/web-sessions/application/access-token/user-access-token-dpop.port';

import {
  ISSUER,
  TOKEN,
  context,
  refreshToken,
  requestWith,
  setup,
  unboundWebToken,
  webToken,
} from '../../../../../../test/support/auth/user-access-jwt.guard.dpop.spec-support';

describe('UserAccessJwtGuard DPoP modes', () => {
  it('off: refuses the DPoP scheme and never consults the proof verifier', async () => {
    const { guard, seen, response } = setup('off', webToken);

    await expect(
      guard.canActivate(
        context(
          requestWith({ authorization: `DPoP ${TOKEN}`, dpop: 'proof' }),
          response,
        ),
      ),
    ).rejects.toMatchObject({ code: 'AUTH_USER_ACCESS_TOKEN_INVALID' });
    expect(seen).toEqual([]);
  });

  it.each<DpopMode>(['verify', 'enforce'])(
    '%s: accepts a bound token with a valid proof and checks it against the request',
    async (mode) => {
      const { guard, seen, response } = setup(mode, webToken);
      const request = requestWith({
        authorization: `DPoP ${TOKEN}`,
        dpop: 'the-proof',
      });

      await expect(guard.canActivate(context(request, response))).resolves.toBe(
        true,
      );

      expect(seen).toEqual([
        {
          proof: 'the-proof',
          method: 'GET',
          url: 'https://api.test.aihub.example.com/v1/me',
          accessToken: TOKEN,
          expectedJkt: 'bound-thumbprint',
          issuer: ISSUER,
        },
      ]);
      expect(request['aihubUser']).toMatchObject({ userId: webToken.userId });
    },
  );

  it('preserves a non-default port in the DPoP proof target URL', async () => {
    const { guard, seen, response } = setup('verify', webToken);
    const request = requestWith({
      authorization: `DPoP ${TOKEN}`,
      dpop: 'the-proof',
    });
    request['host'] = 'api.test.aihub.example.com:3443';

    await expect(guard.canActivate(context(request, response))).resolves.toBe(
      true,
    );

    expect(seen[0]?.url).toBe('https://api.test.aihub.example.com:3443/v1/me');
  });

  it('verify: still accepts Bearer for a web-session token', async () => {
    const { guard, response } = setup('verify', unboundWebToken);

    await expect(
      guard.canActivate(
        context(requestWith({ authorization: `Bearer ${TOKEN}` }), response),
      ),
    ).resolves.toBe(true);
  });

  it('enforce: refuses Bearer for a web-session token and challenges with DPoP', async () => {
    const { guard, response } = setup('enforce', unboundWebToken);

    await expect(
      guard.canActivate(
        context(requestWith({ authorization: `Bearer ${TOKEN}` }), response),
      ),
    ).rejects.toMatchObject({
      code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
      httpStatus: 401,
    });
    expect(response.header).toHaveBeenCalledWith(
      'WWW-Authenticate',
      'DPoP algs="ES256"',
    );
  });

  it('enforce: leaves Bearer working for a token that is not a web-session token', async () => {
    const { guard, response } = setup('enforce', refreshToken);

    await expect(
      guard.canActivate(
        context(requestWith({ authorization: `Bearer ${TOKEN}` }), response),
      ),
    ).resolves.toBe(true);
  });

  it.each([
    [
      'a token that was never bound to a key',
      unboundWebToken,
      { authorization: `DPoP ${TOKEN}`, dpop: 'p' },
    ],
    ['a missing DPoP header', webToken, { authorization: `DPoP ${TOKEN}` }],
    [
      'a duplicated DPoP header',
      webToken,
      { authorization: `DPoP ${TOKEN}`, dpop: ['a', 'b'] },
    ],
  ])(
    'verify: refuses the DPoP scheme with %s',
    async (_label, token, headers) => {
      const { guard, seen, response } = setup('verify', token);

      await expect(
        guard.canActivate(context(requestWith(headers), response)),
      ).rejects.toMatchObject({ code: 'AUTH_USER_ACCESS_TOKEN_INVALID' });
      expect(seen.length).toBeLessThanOrEqual(0);
    },
  );

  it('refuses a proof the verifier rejects', async () => {
    const { guard, response } = setup('enforce', webToken, {
      verify: async () => {
        throw invalidUserAccessToken();
      },
    });

    await expect(
      guard.canActivate(
        context(
          requestWith({ authorization: `DPoP ${TOKEN}`, dpop: 'p' }),
          response,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'AUTH_USER_ACCESS_TOKEN_INVALID',
      httpStatus: 401,
    });
  });

  it('fails closed with a retryable 503, never a fallback, when replay state is unavailable', async () => {
    const { guard, response } = setup('enforce', webToken, {
      verify: async () => {
        throw new Error('redis down');
      },
    });

    await expect(
      guard.canActivate(
        context(
          requestWith({ authorization: `DPoP ${TOKEN}`, dpop: 'p' }),
          response,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });
  });
});
