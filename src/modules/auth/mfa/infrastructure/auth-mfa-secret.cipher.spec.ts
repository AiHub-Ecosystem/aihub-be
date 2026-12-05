import { matchingTotpStep } from '@/modules/auth/mfa/application/mfa-policy';
import { AuthMfaCipher, createAuthMfaCipher } from './auth-mfa-secret.cipher';

const key = Buffer.alloc(32, 9).toString('base64');
const nextKey = Buffer.alloc(32, 10).toString('base64');
// RFC 6238 Appendix B seed, as a public vector for the six-digit profile.
const RFC_TOTP_SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('AuthMfaCipher', () => {
  it('encrypts secrets with AES-GCM and rejects tampering', () => {
    const cipher = new AuthMfaCipher({
      currentKeyId: 'test-key',
      keys: { 'test-key': key },
    });
    const binding = { userId: 'usr_test', factorId: 'mfa_test' };
    const encrypted = cipher.encrypt('totp-secret', binding);

    expect(encrypted.ciphertext).not.toContain('totp-secret');
    expect(cipher.decrypt(encrypted.keyId, encrypted.ciphertext, binding)).toBe(
      'totp-secret',
    );
    expect(() =>
      cipher.decrypt(encrypted.keyId, `${encrypted.ciphertext}x`, binding),
    ).toThrow('Auth MFA ciphertext is invalid');
    expect(() =>
      cipher.decrypt(encrypted.keyId, encrypted.ciphertext, {
        ...binding,
        userId: 'usr_other',
      }),
    ).toThrow('Auth MFA ciphertext is invalid');
  });

  it('loads only the separate rendered key bundle and validates key size', () => {
    const cipher = createAuthMfaCipher({
      source: 'agent-file',
      secretsFile: 'auth-mfa-secrets.json',
      values: {},
      readFile: (path) => {
        expect(path).toBe('auth-mfa-secrets.json');
        return JSON.stringify({
          current_key_id: 'test-key',
          keys: { 'test-key': key },
        });
      },
    });
    const binding = { userId: 'usr_test', factorId: 'mfa_test' };
    const encrypted = cipher.encrypt('secret', binding);
    expect(cipher.decrypt(encrypted.keyId, encrypted.ciphertext, binding)).toBe(
      'secret',
    );
    expect(
      () =>
        new AuthMfaCipher({
          currentKeyId: 'bad-key',
          keys: { 'bad-key': Buffer.alloc(16).toString('base64') },
        }),
    ).toThrow('Auth MFA keyring is invalid');
  });

  it('preserves the OTPs of an unchanged seed when it is re-sealed under the next key', () => {
    const binding = { userId: 'usr_test', factorId: 'mfa_test' };
    const previous = new AuthMfaCipher({
      currentKeyId: 'old-key',
      keys: { 'old-key': key },
    });
    const current = new AuthMfaCipher({
      currentKeyId: 'new-key',
      keys: { 'old-key': key, 'new-key': nextKey },
    });

    const sealed = previous.encrypt(RFC_TOTP_SEED, binding);
    expect(
      matchingTotpStep(
        current.decrypt(sealed.keyId, sealed.ciphertext, binding),
        '287082',
        new Date(59_000),
      ),
    ).toBe(1);
    const resealed = current.encrypt(
      current.decrypt(sealed.keyId, sealed.ciphertext, binding),
      binding,
    );

    expect(resealed.keyId).toBe('new-key');
    expect(resealed.ciphertext).not.toBe(sealed.ciphertext);
    const plaintext = current.decrypt(
      resealed.keyId,
      resealed.ciphertext,
      binding,
    );
    expect(plaintext).toBe(RFC_TOTP_SEED);
    expect(matchingTotpStep(plaintext, '287082', new Date(59_000))).toBe(1);
  });
});
