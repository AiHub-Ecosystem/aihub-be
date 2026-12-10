import { fakeFastifyRequest } from '@/modules/auth/testing/request-stub.spec-support';

import {
  hasDuplicateCookie,
  offersCredentialOutsideTransport,
} from './credential-transport';

describe('offersCredentialOutsideTransport', () => {
  it('accepts a request with nothing but the body transport', () => {
    expect(offersCredentialOutsideTransport(fakeFastifyRequest({}))).toBe(
      false,
    );
  });

  it.each([
    [
      'an Authorization header',
      fakeFastifyRequest({ authorization: 'Bearer x' }),
    ],
    ['a query value', fakeFastifyRequest({ query: { token: 'x' } })],
    ['any cookie', fakeFastifyRequest({ cookies: { analytics: '1' } })],
  ])('refuses %s on a route that reads no cookie', (_label, candidate) => {
    expect(offersCredentialOutsideTransport(candidate)).toBe(true);
  });

  it('lets a cookie route see its own cookie and nothing else', () => {
    const own = fakeFastifyRequest({
      cookieHeader: 'sid=a',
      cookies: { sid: 'a' },
    });
    const other = fakeFastifyRequest({
      cookieHeader: 'sid=a; other=1',
      cookies: { sid: 'a', other: '1' },
    });
    const twice = fakeFastifyRequest({
      cookieHeader: 'sid=a; sid=planted',
      cookies: { sid: 'a' },
    });

    expect(offersCredentialOutsideTransport(own, 'sid')).toBe(false);
    expect(offersCredentialOutsideTransport(other, 'sid')).toBe(true);
    expect(offersCredentialOutsideTransport(twice, 'sid')).toBe(true);
    expect(offersCredentialOutsideTransport(own)).toBe(true);
  });
});

describe('hasDuplicateCookie', () => {
  it('counts the named cookie in the raw header', () => {
    expect(
      hasDuplicateCookie(fakeFastifyRequest({ cookieHeader: 'a=1; a=2' }), 'a'),
    ).toBe(true);
    expect(
      hasDuplicateCookie(fakeFastifyRequest({ cookieHeader: 'a=1; b=2' }), 'a'),
    ).toBe(false);
    expect(hasDuplicateCookie(fakeFastifyRequest({}), 'a')).toBe(false);
  });
});
