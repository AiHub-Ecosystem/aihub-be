import { AppError } from '@/common/errors/app-error';
import { invalidRequest } from '@/common/errors/invalid-request';
import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import {
  AUTH_EMAIL_REQUEST_LIMIT,
  emailDeliveryRequest,
} from '@/modules/auth/local-credentials/application/auth-email-request';
import {
  ARGON2_PREFIX_RATE_LIMIT,
  type CredentialCheckPorts,
} from '@/modules/auth/local-credentials/application/local-credentials';
import {
  type IssuedSession,
  type SessionTokenIssuers,
  issueSession,
} from '@/modules/auth/local-credentials/application/session-token-issuers';
import {
  type NormalizedRegistration,
  type RegistrationInput,
  normalizeEmail,
  normalizeRegistration,
} from '@/modules/auth/local-credentials/public/local-auth';
import {
  type LegalDocumentVersions,
  legalAcceptanceRequiredError,
} from '@/modules/auth/public/legal-acceptance';
import {
  authArgon2Prefix,
  authCallerGroup,
  enforceAuthRateLimits,
} from '@/modules/auth/rate-limit/public/auth-rate-limit';
import type { AuthClock } from '@/modules/auth/shared/application/auth-clock';
import { AuthIdentityConflictError } from '@/modules/auth/shared/application/auth-identity-conflict.error';
import type { AuthSecurityEventRecorderPort } from '@/modules/auth/shared/application/auth-security-event.port';
import type { VerificationTokenRepositoryPort } from '@/modules/auth/verification/application/verification-token-repository.port';
import type { VerificationTokenPort } from '@/modules/auth/verification/application/verification-token.port';
import {
  browserBindingHash,
  enforceVerificationRateLimit,
  signInFromVerification,
} from '@/modules/auth/verification/public/verification-sign-in';
import type {
  LocalRegistrationPort,
  RegisteredLocalAccount,
} from './local-registration.port';
import type { RegistrationAttemptCounterPort } from './registration-attempt-counter.port';

const REGISTRATION_RATE_LIMITS = {
  register: {
    ip: { scope: 'register_ip', limit: 5, windowMs: 15 * 60 * 1000 },
  },
  resend: {
    ip: { scope: 'resend_ip', limit: 3, windowMs: 15 * 60 * 1000 },
  },
} as const;

/**
 * Registration, email verification, and Verification Sign-in. Built by the auth
 * module's composition root, which passes every collaborator explicitly, so this
 * class carries no framework decorators and the clock is never silently the
 * wall clock because a binding went missing.
 */
export class LocalRegistrationService implements LocalRegistrationPort {
  constructor(
    private readonly credentials: CredentialCheckPorts,
    private readonly registrationAttempts: RegistrationAttemptCounterPort,
    private readonly verificationTokens: VerificationTokenRepositoryPort,
    private readonly tokenIssuer: VerificationTokenPort,
    private readonly emailOutbox: EmailOutboxPort,
    private readonly sessionIssuers: SessionTokenIssuers,
    private readonly clock: AuthClock,
    /** Tokens issued from now on need the registration password (ADR-0123). */
    private readonly requireVerificationPassword: boolean,
    private readonly securityEvents: AuthSecurityEventRecorderPort,
    private readonly legalDocumentVersions: LegalDocumentVersions,
  ) {}

  async register(
    input: RegistrationInput,
    ip: string,
    browserBinding?: string,
  ): Promise<RegisteredLocalAccount> {
    if (
      input.legalAcceptance !== undefined &&
      (input.legalAcceptance.termsOfServiceVersion !==
        this.legalDocumentVersions.termsOfService ||
        input.legalAcceptance.privacyPolicyVersion !==
          this.legalDocumentVersions.privacyPolicy)
    ) {
      throw legalAcceptanceRequiredError();
    }
    let normalized: NormalizedRegistration;
    try {
      normalized = normalizeRegistration(input);
    } catch (error) {
      throw invalidRequest(error);
    }

    const now = this.clock.now();
    await this.registrationAttempts.count({ email: normalized.email, now });

    return this.emailOutbox.withAdmission('verification_email', async () => {
      // Before the limits are spent: an outage is not the caller's fault.
      await enforceAuthRateLimits(this.credentials.rateLimiter, [
        { ...REGISTRATION_RATE_LIMITS.register.ip, key: authCallerGroup(ip) },
        {
          ...AUTH_EMAIL_REQUEST_LIMIT,
          key: JSON.stringify([authCallerGroup(ip), normalized.email]),
        },
      ]);
      await enforceAuthRateLimits(this.credentials.rateLimiter, [
        { ...ARGON2_PREFIX_RATE_LIMIT, key: authArgon2Prefix(ip) },
      ]);

      const issued = this.tokenIssuer.issue(now);
      const passwordHash = await this.credentials.passwordHasher.hash(
        normalized.password,
      );
      let emailDeliveryStatus: 'queued' | 'suppressed';

      try {
        emailDeliveryStatus = await this.credentials.userAccounts.register({
          email: normalized.email,
          username: normalized.username,
          passwordHash,
          tokenId: issued.id,
          tokenHash: issued.hash,
          tokenExpiresAt: issued.expiresAt,
          requiresPassword: this.requireVerificationPassword,
          ...browserBindingHash(this.tokenIssuer, browserBinding),
          // Committed with the account or not at all (ADR-0074).
          emailDelivery: emailDeliveryRequest(
            'verification_email',
            {
              email: normalized.email,
              token: issued.raw,
              expiresAt: issued.expiresAt.toISOString(),
            },
            now,
            issued.id,
          ),
          ...(input.legalAcceptance === undefined
            ? {}
            : {
                legalAcceptance: {
                  termsOfServiceVersion:
                    input.legalAcceptance.termsOfServiceVersion,
                  privacyPolicyVersion:
                    input.legalAcceptance.privacyPolicyVersion,
                },
              }),
          now,
        });
      } catch (error) {
        if (error instanceof AuthIdentityConflictError) {
          throw new AppError({
            code: 'AUTH_IDENTITY_UNAVAILABLE',
            message: 'Email or username is unavailable',
            retryable: false,
          });
        }
        throw error;
      }

      return {
        email: normalized.email,
        username: normalized.username,
        status: 'pending_verification',
        emailDeliveryStatus,
      };
    });
  }

  async verify(
    token: string,
    ip: string,
    browserBinding?: string,
    password?: string,
  ): Promise<IssuedSession | undefined> {
    return signInFromVerification(
      {
        store: this.verificationTokens,
        tokens: this.tokenIssuer,
        passwordHasher: this.credentials.passwordHasher,
        clock: this.clock,
        securityEvents: this.securityEvents,
        enforceRateLimit: async () =>
          enforceVerificationRateLimit(this.credentials.rateLimiter, ip),
      },
      { token, browserBinding, password },
      (now) => {
        // The claim and Refresh Session commit in one repository transaction (ADR-0054).
        const refreshToken = this.sessionIssuers.refreshTokens.issue(now);
        return {
          signInSession: {
            kind: 'refresh',
            token: refreshToken,
            issuedAt: now,
          },
          issue: async (userId) =>
            issueSession(this.sessionIssuers, userId, refreshToken),
        };
      },
    );
  }

  async resend(
    email: string,
    ip: string,
    browserBinding?: string,
  ): Promise<void> {
    let normalizedEmail: string;
    try {
      normalizedEmail = normalizeEmail(email);
    } catch (error) {
      throw invalidRequest(error);
    }

    await this.emailOutbox.withAdmission('verification_email', async () => {
      await enforceAuthRateLimits(this.credentials.rateLimiter, [
        { ...REGISTRATION_RATE_LIMITS.resend.ip, key: authCallerGroup(ip) },
        {
          ...AUTH_EMAIL_REQUEST_LIMIT,
          key: JSON.stringify([authCallerGroup(ip), normalizedEmail]),
        },
      ]);

      const now = this.clock.now();
      const issued = this.tokenIssuer.issue(now);
      // The address is already canonical here, so the request can be sealed before
      // the repository knows whether a target exists. A repository that finds no
      // target writes neither the rotation nor the request, and the route stays
      // generic either way: it must not reveal that a request was queued.
      await this.verificationTokens.rotateVerificationToken({
        email: normalizedEmail,
        tokenId: issued.id,
        tokenHash: issued.hash,
        tokenExpiresAt: issued.expiresAt,
        requiresPassword: this.requireVerificationPassword,
        ...browserBindingHash(this.tokenIssuer, browserBinding),
        emailDelivery: emailDeliveryRequest(
          'verification_email',
          {
            email: normalizedEmail,
            token: issued.raw,
            expiresAt: issued.expiresAt.toISOString(),
          },
          now,
          issued.id,
        ),
        now,
      });
    });
  }
}
