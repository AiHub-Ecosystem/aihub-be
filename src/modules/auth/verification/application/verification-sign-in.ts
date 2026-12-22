import type { PasswordHasherPort } from '@/modules/auth/local-credentials/application/password-hasher.port';
import { type AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import {
  authCallerGroup,
  enforceAuthRateLimits,
} from '@/modules/auth/rate-limit/public/auth-rate-limit';
import type { AuthClock } from '@/modules/auth/shared/application/auth-clock';
import type { AuthSecurityEventRecorderPort } from '@/modules/auth/shared/application/auth-security-event.port';
import { invalidVerificationToken } from '@/modules/auth/shared/application/local-auth-errors';
import { recordCredentialLoginFailure } from '@/modules/auth/shared/application/record-credential-login-failure';
import {
  proveVerificationPassword,
  verificationPasswordInvalid,
} from './verification-password';
import type {
  ConsumeVerificationTokenInput,
  VerificationTokenRepositoryPort,
} from './verification-token-repository.port';
import { type VerificationTokenPort } from './verification-token.port';

/** Browser verification uses the peer IP; BFF verification uses the token hash. */
const VERIFICATION_RATE_LIMITS = {
  ip: { scope: 'verify_ip', limit: 10, windowMs: 5 * 60 * 1000 },
  token: {
    scope: 'web_session_verification_token',
    limit: 10,
    windowMs: 5 * 60 * 1000,
  },
} as const;

export async function enforceVerificationRateLimit(
  rateLimiter: AuthRateLimiterPort,
  ip: string,
): Promise<void> {
  await enforceAuthRateLimits(rateLimiter, [
    { ...VERIFICATION_RATE_LIMITS.ip, key: authCallerGroup(ip) },
  ]);
}

export async function enforceWebSessionVerificationRateLimit(
  rateLimiter: AuthRateLimiterPort,
  tokenHash: string,
): Promise<void> {
  await enforceAuthRateLimits(rateLimiter, [
    { ...VERIFICATION_RATE_LIMITS.token, key: tokenHash },
  ]);
}

interface VerificationSignInSession<T> {
  readonly signInSession: ConsumeVerificationTokenInput['signInSession'];
  issue(userAccountId: string): Promise<T>;
}

interface VerificationSignInPorts {
  readonly store: VerificationTokenRepositoryPort;
  readonly tokens: VerificationTokenPort;
  readonly passwordHasher: PasswordHasherPort;
  readonly clock: AuthClock;
  readonly securityEvents: AuthSecurityEventRecorderPort;
  readonly enforceRateLimit: (token: string) => Promise<void>;
  readonly mapConsumeFailure?: (error: unknown) => Error;
}

/** Proves, claims, and issues a verification sign-in through one durable claim. */
export async function signInFromVerification<T>(
  ports: VerificationSignInPorts,
  input: {
    readonly token: string;
    readonly browserBinding: string | undefined;
    readonly password?: string | undefined;
  },
  prepareSession: (now: Date) => VerificationSignInSession<T>,
): Promise<T | undefined> {
  await ports.enforceRateLimit(input.token);

  const now = ports.clock.now();
  const session = prepareSession(now);
  const tokenHash = ports.tokens.hash(input.token);
  let userAccountId: string | undefined;
  let proof: Awaited<ReturnType<typeof proveVerificationPassword>>;
  try {
    proof = await proveVerificationPassword(
      {
        store: ports.store,
        hasher: ports.passwordHasher,
        rememberUserAccountId: (userId) => {
          userAccountId = userId;
        },
      },
      { tokenHash, password: input.password, now },
    );
  } catch (error) {
    recordCredentialLoginFailure(
      error,
      userAccountId,
      ports.clock,
      ports.securityEvents,
    );
    throw error;
  }

  let outcome;
  try {
    outcome = await ports.store.consumeVerificationToken({
      tokenHash,
      ...browserBindingHash(ports.tokens, input.browserBinding),
      ...proof,
      signInSession: session.signInSession,
      now,
    });
  } catch (error) {
    throw ports.mapConsumeFailure?.(error) ?? error;
  }

  if (outcome.kind === 'password_required') {
    const error = verificationPasswordInvalid();
    recordCredentialLoginFailure(
      error,
      userAccountId,
      ports.clock,
      ports.securityEvents,
    );
    throw error;
  }
  if (outcome.kind === 'invalid') throw invalidVerificationToken();
  if (outcome.kind === 'verified') return undefined;

  const issued = await session.issue(outcome.userId);
  ports.securityEvents.record({
    event: 'verification_sign_in',
    userAccountId: outcome.userId,
    occurredAt: now,
  });
  return issued;
}

/**
 * The Signup Browser Binding is stored and compared only as a hash, and the
 * hash is the one function that issued the token, so the two routes cannot
 * drift onto different ones.
 */
export function browserBindingHash(
  tokens: VerificationTokenPort,
  browserBinding: string | undefined,
): { readonly browserBindingHash?: string } {
  return browserBinding === undefined
    ? {}
    : { browserBindingHash: tokens.hash(browserBinding) };
}
