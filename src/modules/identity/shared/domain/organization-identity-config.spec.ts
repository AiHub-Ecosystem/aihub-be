import {
  TEST_RSA_1024_MODULUS,
  TEST_RSA_2047_MODULUS,
  TEST_RSA_2048_MODULUS,
} from '@/modules/identity/testing/jwks-key-provider.spec-support';
import {
  type PublicJsonWebKeySet,
  isSafeJwksUrl,
  parsePublicJsonWebKeySet,
} from './organization-identity-config';

const rsaKey = {
  kty: 'RSA',
  n: TEST_RSA_2048_MODULUS,
  e: 'AQAB',
  alg: 'RS256',
  kid: 'rsa-1',
};

describe('organization identity configuration invariants', () => {
  it('accepts a public RSA/EC JWKS shape', () => {
    const result = parsePublicJsonWebKeySet({
      keys: [rsaKey, { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }],
    });

    expect(result).toEqual<PublicJsonWebKeySet>({
      keys: [rsaKey, { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }],
    });
  });

  it.each([
    undefined,
    null,
    {},
    { keys: [] },
    { keys: [{ kty: 'oct', k: 'secret' }] },
    { keys: [{ ...rsaKey, d: 'private-exponent' }] },
    { keys: [{ kty: 'RSA', n: 'missing-exponent' }] },
    { keys: [{ ...rsaKey, n: 'not a base64url value' }] },
    { keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y', alg: 'RS256' }] },
    { keys: [{ ...rsaKey, use: 'enc' }] },
    { keys: [{ ...rsaKey, key_ops: ['sign'] }] },
    { keys: [{ ...rsaKey, key_ops: ['verify', 7] }] },
    { keys: [{ ...rsaKey, kid: 42 }] },
  ])('rejects a non-public or incomplete JWKS: %p', (value) => {
    expect(parsePublicJsonWebKeySet(value)).toBeUndefined();
  });

  it('rejects the whole document when one candidate is unusable', () => {
    expect(
      parsePublicJsonWebKeySet({ keys: [rsaKey, { ...rsaKey, use: 'enc' }] }),
    ).toBeUndefined();
  });

  it.each([
    ['1024-bit modulus', TEST_RSA_1024_MODULUS],
    ['256-byte encoding with a 2047-bit modulus', TEST_RSA_2047_MODULUS],
  ])('rejects an RSA key with a %s', (_name, modulus) => {
    expect(
      parsePublicJsonWebKeySet({
        keys: [{ ...rsaKey, n: modulus }],
      }),
    ).toBeUndefined();
  });

  it('accepts an RSA modulus with exactly 2048 bits', () => {
    expect(
      parsePublicJsonWebKeySet({
        keys: [rsaKey],
      }),
    ).toEqual({ keys: [rsaKey] });
  });

  it.each([
    ['numeric', -1],
    ['invalid base64url length', 'A'],
    ['non-canonical base64url padding bits', 'AB'],
    ['zero', 'AA'],
    ['oversized', `g${'A'.repeat(65_536)}`],
  ])('rejects a %s RSA modulus safely', (_name, modulus) => {
    expect(
      parsePublicJsonWebKeySet({ keys: [{ ...rsaKey, n: modulus }] }),
    ).toBeUndefined();
  });

  it('accepts a JWKS at the 16-key ceiling', () => {
    const keys = Array.from({ length: 16 }, (_, index) => ({
      ...rsaKey,
      kid: `rsa-${index}`,
    }));

    expect(parsePublicJsonWebKeySet({ keys })).toEqual({ keys });
  });

  it('rejects a JWKS above the 16-key ceiling without truncating it', () => {
    const keys = Array.from({ length: 17 }, (_, index) => ({
      ...rsaKey,
      kid: `rsa-${index}`,
    }));

    expect(parsePublicJsonWebKeySet({ keys })).toBeUndefined();
  });
});

describe('isSafeJwksUrl', () => {
  it.each([
    'https://idp.example.com/.well-known/jwks.json',
    'https://idp.example.com:443/jwks',
  ])('accepts %s', (value) => {
    expect(isSafeJwksUrl(value)).toBe(true);
    expect(isSafeJwksUrl(new URL(value))).toBe(true);
  });

  it.each([
    'http://idp.example.com/jwks',
    'ftp://idp.example.com/jwks',
    'https://user@idp.example.com/jwks',
    'https://user:secret@idp.example.com/jwks',
    'https://:secret@idp.example.com/jwks',
    'https://idp.example.com:8443/jwks',
    'https://idp.example.com:80/jwks',
    'not a url',
    '',
  ])('refuses %p', (value) => {
    expect(isSafeJwksUrl(value)).toBe(false);
  });
});
