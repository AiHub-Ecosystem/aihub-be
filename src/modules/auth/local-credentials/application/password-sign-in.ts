import type {
  AuthMfaServicePort,
  MfaSessionProof,
} from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import type { AuthClock } from '@/modules/auth/shared/application/auth-clock';
import type { AuthSecurityEventRecorderPort } from '@/modules/auth/shared/application/auth-security-event.port';
import { withCredentialLoginFailureRecording } from '@/modules/auth/shared/application/record-credential-login-failure';
import {
  type AuthenticatedCredentials,
  type CredentialCheckPorts,
  authenticateCredentials,
  rejectCredentials,
  upgradePasswordHashIfNeeded,
} from './local-credentials';

interface PasswordSignInPorts {
  readonly credentials: CredentialCheckPorts;
  readonly mfa: AuthMfaServicePort;
  readonly clock: AuthClock;
  readonly securityEvents: AuthSecurityEventRecorderPort;
}

interface PasswordSignInSession<T> {
  issue(
    credentials: AuthenticatedCredentials,
    now: Date,
    ip: string,
    mfaProof: MfaSessionProof | undefined,
  ): Promise<T>;
  mapUpgradeFailure?: (error: unknown) => Error;
}

type PasswordSignInOutcome<T> =
  | { readonly kind: 'session'; readonly session: T }
  | { readonly kind: 'mfa-required' };

/** The single password, MFA, upgrade, and audit sequence for Auth sessions. */
export async function signInWithPassword<T>(
  ports: PasswordSignInPorts,
  input: {
    readonly email: string;
    readonly password: string;
    readonly mfa_code?: string;
  },
  ip: string,
  session: PasswordSignInSession<T>,
): Promise<PasswordSignInOutcome<T>> {
  return withCredentialLoginFailureRecording(
    async (rememberUserAccountId) => {
      const credentials = await authenticateCredentials(
        ports.credentials,
        input,
        ip,
        rememberUserAccountId,
      );
      rememberUserAccountId(credentials.userId);

      const mfa = await ports.mfa.loginProof(
        credentials.userId,
        input.mfa_code,
      );
      if (mfa.kind === 'required') return { kind: 'mfa-required' };
      if (mfa.kind === 'invalid') {
        return rejectCredentials(
          ports.credentials.rateLimiter,
          ip,
          credentials.email,
        );
      }

      const now = ports.clock.now();
      let currentCredentials: AuthenticatedCredentials;
      try {
        currentCredentials = await upgradePasswordHashIfNeeded(
          ports.credentials,
          credentials,
          input.password,
          now,
          ip,
        );
      } catch (error) {
        throw session.mapUpgradeFailure?.(error) ?? error;
      }

      const issued = await session.issue(
        currentCredentials,
        now,
        ip,
        mfa.kind === 'proved' ? mfa.proof : undefined,
      );
      ports.securityEvents.record({
        event: 'login_succeeded',
        userAccountId: credentials.userId,
        occurredAt: now,
      });
      return { kind: 'session', session: issued };
    },
    ports.clock,
    ports.securityEvents,
  );
}
