import { AppError } from '@/common/errors/app-error';
import type { IdMinter } from '@/common/ids/prefixed-id';
import type { UserAccountRepositoryPort } from '@/modules/auth/accounts/application/user-account.port';
import type { QueueEmailDeliveryRequestInput } from '@/modules/auth/email-delivery/application/email-outbox.port';
import type { PasswordHasherPort } from '@/modules/auth/local-credentials/application/password-hasher.port';
import {
  authenticateCredentials,
  checkLoginLimits,
  rejectCredentials,
} from '@/modules/auth/local-credentials/public/credential-check';
import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import type { AuthClock } from '@/modules/auth/shared/application/auth-clock';
import type { AuthSecurityEventRecorderPort } from '@/modules/auth/shared/application/auth-security-event.port';
import { invalidCredentials } from '@/modules/auth/shared/application/local-auth-errors';
import type {
  AuthMfaCipherPort,
  AuthMfaRepositoryPort,
  AuthMfaServicePort,
  MfaSessionProof,
  RecoveryCodeStatus,
  RegenerateRecoveryCodesInput,
} from './auth-mfa-repository.port';
import {
  generateMfaRecoveryCodes,
  generateTotpSecret,
  hashMfaRecoveryCode,
  matchingTotpStep,
  verifyTotp,
} from './mfa-policy';

const AUTHENTICATOR_LABEL = 'AIHUB';

function alreadyEnabled(): AppError {
  return new AppError({
    code: 'AUTH_MFA_ALREADY_ENABLED',
    message:
      'A TOTP factor is already enabled; remove it before enrolling again',
    retryable: false,
  });
}

export class AuthMfaService implements AuthMfaServicePort {
  constructor(
    private readonly repository: AuthMfaRepositoryPort,
    private readonly cipher: AuthMfaCipherPort,
    private readonly userAccounts: UserAccountRepositoryPort,
    private readonly passwordHasher: PasswordHasherPort,
    private readonly rateLimiter: AuthRateLimiterPort,
    private readonly newFactorId: IdMinter,
    private readonly clock: AuthClock,
    private readonly securityEvents: AuthSecurityEventRecorderPort,
  ) {}

  readRecoveryCodeStatus(
    userId: string,
  ): Promise<RecoveryCodeStatus | undefined> {
    return this.repository.readRecoveryCodeStatus(userId);
  }

  async regenerateRecoveryCodes(
    input: RegenerateRecoveryCodesInput,
  ): Promise<readonly string[]> {
    const credentials = await this.reauthenticate(
      input.userId,
      input.password,
      input.ip,
    );
    const factor = await this.repository.findActiveFactor(input.userId);
    if (factor === undefined) throw invalidCredentials();

    const now = this.clock.now();
    const secret = this.cipher.decrypt(factor.keyId, factor.ciphertext, factor);
    const totpStep = matchingTotpStep(secret, input.code, now);
    if (totpStep === undefined) {
      return rejectCredentials(this.rateLimiter, input.ip, credentials.email);
    }
    const recoveryCodes = generateMfaRecoveryCodes();
    const outcome = await this.repository.replaceRecoveryCodes({
      userId: input.userId,
      factorId: factor.factorId,
      email: credentials.email,
      expectedPasswordHash: credentials.passwordHash,
      version: input.version,
      totpStep,
      recoveryCodeHashes: recoveryCodes.map(hashMfaRecoveryCode),
      emailDelivery: this.emailDelivery(
        'mfa_recovery_codes_regenerated_notification',
        { email: credentials.email },
        now,
      ),
      now,
    });
    if (outcome === 'stale') {
      throw new AppError({
        code: 'AUTH_RECOVERY_CODES_STALE',
        message:
          'The Recovery Code set changed. Read the MFA status and try again.',
        retryable: false,
      });
    }
    if (outcome === 'invalid') {
      return rejectCredentials(this.rateLimiter, input.ip, credentials.email);
    }

    this.securityEvents.record({
      event: 'recovery_codes_regenerated',
      userAccountId: input.userId,
      occurredAt: now,
    });
    return recoveryCodes;
  }

  async loginProof(
    userId: string,
    code: string | undefined,
  ): Promise<
    | { readonly kind: 'none' }
    | { readonly kind: 'required' }
    | { readonly kind: 'invalid' }
    | { readonly kind: 'proved'; readonly proof: MfaSessionProof }
  > {
    const factor = await this.repository.findActiveFactor(userId);
    if (factor === undefined) {
      return code === undefined ? { kind: 'none' } : { kind: 'invalid' };
    }
    if (code === undefined) return { kind: 'required' };

    const secret = this.cipher.decrypt(factor.keyId, factor.ciphertext, factor);
    const step = matchingTotpStep(secret, code, this.clock.now());
    if (step !== undefined) {
      return {
        kind: 'proved',
        proof: { kind: 'totp', factorId: factor.factorId, step },
      };
    }
    return {
      kind: 'proved',
      proof: { kind: 'recovery', codeHash: hashMfaRecoveryCode(code) },
    };
  }

  /**
   * The fresh-password proof a factor change needs: the password must belong to
   * the account whose factor changes. A password that opens another account
   * consumes the login limits and fails like any wrong password.
   */
  private async reauthenticate(userId: string, password: string, ip: string) {
    const credentials = await authenticateCredentials(
      {
        userAccounts: this.userAccounts,
        passwordHasher: this.passwordHasher,
        rateLimiter: this.rateLimiter,
      },
      { email: await this.emailForUser(userId), password },
      ip,
    );
    if (credentials.userId !== userId) {
      return rejectCredentials(this.rateLimiter, ip, credentials.email);
    }
    return credentials;
  }

  async beginEnrollment(input: {
    readonly userId: string;
    readonly password: string;
    readonly ip: string;
  }): Promise<{ readonly secret: string; readonly otpauthUri: string }> {
    const credentials = await this.reauthenticate(
      input.userId,
      input.password,
      input.ip,
    );

    const secret = generateTotpSecret();
    const factorId = this.newFactorId(this.clock.now());
    const encrypted = this.cipher.encrypt(secret, {
      userId: input.userId,
      factorId,
    });
    const saved = await this.repository.savePendingFactor({
      factorId,
      userId: input.userId,
      expectedPasswordHash: credentials.passwordHash,
      keyId: encrypted.keyId,
      ciphertext: encrypted.ciphertext,
      now: this.clock.now(),
    });
    if (!saved) throw alreadyEnabled();

    const label = encodeURIComponent(
      `${AUTHENTICATOR_LABEL}:${credentials.email}`,
    );
    const otpauthUri = `otpauth://totp/${label}?secret=${secret}&issuer=${AUTHENTICATOR_LABEL}&algorithm=SHA1&digits=6&period=30`;
    return { secret, otpauthUri };
  }

  async confirmEnrollment(input: {
    readonly userId: string;
    readonly code: string;
    readonly ip: string;
  }): Promise<readonly string[]> {
    const factor = await this.repository.findPendingFactor(input.userId);
    if (factor === undefined) throw invalidCredentials();
    await checkLoginLimits(this.rateLimiter, input.ip, factor.email);
    const secret = this.cipher.decrypt(factor.keyId, factor.ciphertext, factor);
    if (!verifyTotp(secret, input.code, this.clock.now())) {
      return rejectCredentials(this.rateLimiter, input.ip, factor.email);
    }

    const recoveryCodes = generateMfaRecoveryCodes();
    const now = this.clock.now();
    const confirmed = await this.repository.confirmFactor({
      factorId: factor.factorId,
      userId: input.userId,
      email: factor.email,
      recoveryCodeHashes: recoveryCodes.map(hashMfaRecoveryCode),
      emailDelivery: this.emailDelivery(
        'mfa_enabled_notification',
        { email: factor.email },
        now,
      ),
      now,
    });
    if (!confirmed) throw invalidCredentials();
    return recoveryCodes;
  }

  async removeFactor(input: {
    readonly userId: string;
    readonly proof: { readonly password: string } | { readonly code: string };
    readonly ip: string;
  }): Promise<void> {
    const factor = await this.repository.findActiveFactor(input.userId);
    let email = factor?.email;
    let expectedPasswordHash: string | undefined;
    let totpStep: number | undefined;
    if ('password' in input.proof) {
      const credentials = await this.reauthenticate(
        input.userId,
        input.proof.password,
        input.ip,
      );
      email = credentials.email;
      expectedPasswordHash = credentials.passwordHash;
    } else {
      if (factor === undefined) throw invalidCredentials();
      await checkLoginLimits(this.rateLimiter, input.ip, factor.email);
      const secret = this.cipher.decrypt(
        factor.keyId,
        factor.ciphertext,
        factor,
      );
      totpStep = matchingTotpStep(secret, input.proof.code, this.clock.now());
      if (totpStep === undefined) {
        return rejectCredentials(this.rateLimiter, input.ip, factor.email);
      }
      email = factor.email;
    }

    const now = this.clock.now();
    const removed = await this.repository.removeFactor({
      factorId: factor?.factorId,
      userId: input.userId,
      email: email ?? '',
      ...(expectedPasswordHash === undefined ? {} : { expectedPasswordHash }),
      ...(totpStep === undefined ? {} : { totpStep }),
      emailDelivery:
        factor === undefined
          ? undefined
          : this.emailDelivery(
              'mfa_removed_notification',
              { email: factor.email },
              now,
            ),
      now,
    });
    if (!removed) {
      if (totpStep !== undefined && email !== undefined) {
        return rejectCredentials(this.rateLimiter, input.ip, email);
      }
      throw invalidCredentials();
    }
  }

  private async emailForUser(userId: string): Promise<string> {
    const identity = await this.userAccounts.findLoginIdentityByUserId(userId);
    if (identity === undefined || identity.status !== 'active') {
      throw invalidCredentials();
    }
    return identity.email;
  }

  private emailDelivery(
    kind:
      | 'mfa_enabled_notification'
      | 'mfa_removed_notification'
      | 'mfa_recovery_codes_regenerated_notification',
    payload: { readonly email: string },
    now: Date,
  ): QueueEmailDeliveryRequestInput {
    return {
      kind,
      payload,
      createdAt: now,
    };
  }
}
