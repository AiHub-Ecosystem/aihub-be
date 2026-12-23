import { TEST_RSA_2048_MODULUS } from '@/modules/identity/testing/jwks-key-provider.spec-support';
import {
  identityConfigFromRow,
  storedIdentityConfigFromRow,
} from './postgres-organization-identity-config.repository';

const row = {
  organizationId: 'org_acme',
  issuer: 'https://acme.edu',
  jwksUrl: 'https://acme.edu/.well-known/jwks.json',
  publicKeysJwks: null,
  allowedAlgorithms: ['RS256', 'ES256'],
  maxAssertionTtlSeconds: 300,
  status: 'active',
  jwksCacheVersion: 1n,
  updatedAt: new Date('2026-09-22T12:34:56.000Z'),
  revision: 7n,
};

describe('identityConfigFromRow', () => {
  it('maps the stored settings an Organization signed assertions against', () => {
    expect(identityConfigFromRow(row)).toEqual({
      organizationId: 'org_acme',
      jwksCacheVersion: '1',
      issuer: 'https://acme.edu',
      jwksUrl: 'https://acme.edu/.well-known/jwks.json',
      publicKeysJwks: null,
      allowedAlgorithms: ['RS256', 'ES256'],
      maxAssertionTtlSeconds: 300,
      status: 'active',
    });
  });

  it('keeps a cache version above the safe integer range exact', () => {
    expect(
      identityConfigFromRow({
        ...row,
        jwksCacheVersion: 9_007_199_254_740_993n,
      })?.jwksCacheVersion,
    ).toBe('9007199254740993');
  });

  it('keeps a normalized raw bigint version exact', () => {
    expect(
      identityConfigFromRow({
        ...row,
        jwksCacheVersion: '9007199254740993',
      })?.jwksCacheVersion,
    ).toBe('9007199254740993');
  });

  it('keeps an inline key set and a disabled status', () => {
    expect(
      identityConfigFromRow({
        ...row,
        jwksUrl: null,
        publicKeysJwks: {
          keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }],
        },
        status: 'disabled',
      }),
    ).toMatchObject({
      jwksUrl: null,
      publicKeysJwks: {
        keys: [{ kty: 'RSA', n: TEST_RSA_2048_MODULUS, e: 'AQAB' }],
      },
      status: 'disabled',
    });
  });

  it('keeps an inline key set at the 16-key ceiling', () => {
    const keys = Array.from({ length: 16 }, (_unused, index) => ({
      kty: 'RSA',
      n: TEST_RSA_2048_MODULUS,
      e: 'AQAB',
      kid: `key-${index}`,
    }));

    expect(
      identityConfigFromRow({
        ...row,
        jwksUrl: null,
        publicKeysJwks: { keys },
      })?.publicKeysJwks,
    ).toEqual({ keys });
  });

  it.each([
    ['an algorithm outside the allowlist', { allowedAlgorithms: ['HS256'] }],
    ['a duplicated algorithm', { allowedAlgorithms: ['RS256', 'RS256'] }],
    ['an empty algorithm list', { allowedAlgorithms: [] }],
    ['a non-HTTPS key URL', { jwksUrl: 'http://acme.edu/jwks.json' }],
    [
      'a key URL on a non-443 port',
      { jwksUrl: 'https://acme.edu:8443/jwks.json' },
    ],
    [
      'an inline JWKS above the key ceiling',
      {
        jwksUrl: null,
        publicKeysJwks: {
          keys: Array.from({ length: 17 }, (_, index) => ({
            kty: 'RSA',
            n: TEST_RSA_2048_MODULUS,
            e: 'AQAB',
            kid: `key-${index}`,
          })),
        },
      },
    ],
    [
      'neither a key URL nor an inline key set',
      { jwksUrl: null, publicKeysJwks: null },
    ],
    ['a TTL outside its bounds', { maxAssertionTtlSeconds: 3_601 }],
    ['a status outside its vocabulary', { status: 'pending' }],
    ['a cache version that is not a positive bigint', { jwksCacheVersion: 0n }],
  ])('refuses %s', (_reason, override) => {
    expect(identityConfigFromRow({ ...row, ...override })).toBeUndefined();
  });

  it('refuses stored private JWK members rather than returning part of them', () => {
    expect(
      identityConfigFromRow({
        ...row,
        publicKeysJwks: {
          keys: [
            {
              kty: 'RSA',
              n: TEST_RSA_2048_MODULUS,
              e: 'AQAB',
              d: 'private-material',
            },
          ],
        },
      }),
    ).toBeUndefined();
  });
});

describe('storedIdentityConfigFromRow', () => {
  it('adds the update time a stored configuration carries', () => {
    expect(storedIdentityConfigFromRow({ ...row, status: 'disabled' })).toEqual(
      {
        organizationId: 'org_acme',
        jwksCacheVersion: '1',
        issuer: 'https://acme.edu',
        jwksUrl: 'https://acme.edu/.well-known/jwks.json',
        publicKeysJwks: null,
        allowedAlgorithms: ['RS256', 'ES256'],
        maxAssertionTtlSeconds: 300,
        status: 'disabled',
        updatedAt: new Date('2026-09-22T12:34:56.000Z'),
        revision: '7',
      },
    );
  });

  it('keeps a revision above the safe integer range exact', () => {
    expect(
      storedIdentityConfigFromRow({ ...row, revision: 9007199254740993n })
        ?.revision,
    ).toBe('9007199254740993');
  });

  it.each([undefined, null, 0n, -1n, 'x', 1.5])(
    'refuses a row whose revision is %p',
    (revision) => {
      expect(storedIdentityConfigFromRow({ ...row, revision })).toBeUndefined();
    },
  );

  it('refuses a row with no usable update time', () => {
    expect(
      storedIdentityConfigFromRow({ ...row, updatedAt: 'yesterday' }),
    ).toBeUndefined();
  });
});
