import { createHash } from 'node:crypto';

import {
  TOTP_CODE_PATTERN,
  generateMfaRecoveryCodes,
  generateTotpSecret,
  hashMfaRecoveryCode,
  isTotpStepAccepted,
  recoveryCodesVersion,
  verifyTotp,
} from './mfa-policy';

describe('MFA policy', () => {
  it('accepts TOTP when it matches exactly one step within the tolerance window', () => {
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    const now = new Date(59_000);
    expect(verifyTotp(secret, '287082', now)).toBe(true);
    expect(verifyTotp(secret, '287082', new Date(89_000))).toBe(true);
    expect(verifyTotp(secret, '287082', new Date(119_000))).toBe(false);
    expect(verifyTotp(secret, '000000', now)).toBe(false);
    expect(verifyTotp(secret, '468457', new Date(153_567 * 30_000))).toBe(true);
    expect(verifyTotp(secret, '468457', new Date(153_568 * 30_000))).toBe(
      false,
    );
    expect(verifyTotp(secret, '755224', new Date(0))).toBe(true);
    expect(verifyTotp(secret, '755224', new Date(30_000))).toBe(true);
    expect(verifyTotp(secret, '000000', new Date(0))).toBe(false);
    expect(verifyTotp(secret, '026920', new Date(30 * 30_000))).toBe(true);
    const generated = Array.from({ length: 32 }, generateTotpSecret);
    expect(generated.every((value) => /^[A-Z2-7]{32}$/u.test(value))).toBe(
      true,
    );
    expect(generated.some((value) => value[0] !== 'A')).toBe(true);
    // The second character carries bits of the first byte; without them it stays in A-D.
    expect(generated.some((value) => /^.[^A-D]/u.test(value))).toBe(true);
  });

  it.each([
    [-1, false],
    [0, true],
    [1, true],
    [2, true],
    [3, false],
  ])(
    'answers whether step %i is still accepted during step 1',
    (step, accepted) => {
      expect(isTotpStepAccepted(step, new Date(59_000))).toBe(accepted);
    },
  );

  it.each([' 287082', '287082 ', '0287082', '28708', 'abcdef'])(
    'refuses %j, which is not exactly six digits',
    (code) => {
      expect(TOTP_CODE_PATTERN.test(code)).toBe(false);
      expect(
        verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', code, new Date(59_000)),
      ).toBe(false);
      expect(verifyTotp('not-base32', code, new Date(59_000))).toBe(false);
    },
  );

  it.each(['gezdgnbv-not-base32', 'GEZDGNBV-not-base32'])(
    'fails loudly on a stored secret %s that is not base32 rather than answering false',
    (secret) => {
      expect(() => verifyTotp(secret, '287082', new Date(59_000))).toThrow(
        'TOTP secret is invalid',
      );
    },
  );

  it('generates independent one-time recovery code values and hashes them normalized', () => {
    const codes = generateMfaRecoveryCodes();
    expect(codes).toHaveLength(8);
    expect(new Set(codes).size).toBe(8);
    expect(
      codes.every((code) => /^[A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}$/u.test(code)),
    ).toBe(true);
    expect(hashMfaRecoveryCode(codes[0]!)).toBe(
      hashMfaRecoveryCode(codes[0]!.replaceAll('-', '').toLowerCase()),
    );
    expect(hashMfaRecoveryCode('  abcd-efgh-ijkl-mnop  ')).toBe(
      createHash('sha256').update('ABCDEFGHIJKLMNOP').digest('hex'),
    );
    expect(hashMfaRecoveryCode('not-a-recovery-code')).not.toBe(
      hashMfaRecoveryCode(codes[0]!),
    );
    expect(recoveryCodesVersion('mfa_1', 2n)).toBe(
      createHash('sha256').update('mfa_1:2').digest('hex'),
    );
  });
});
