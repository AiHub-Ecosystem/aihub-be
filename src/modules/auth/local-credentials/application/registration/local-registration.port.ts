import type { IssuedSession } from '@/modules/auth/local-credentials/application/session-token-issuers';
import type { RegistrationInput } from '@/modules/auth/local-credentials/domain/local-auth';

export interface RegisteredLocalAccount {
  readonly email: string;
  readonly username: string;
  readonly status: 'pending_verification';
  /** Acceptance-time only: the request is queued, not yet with the provider. */
  readonly emailDeliveryStatus: 'queued' | 'suppressed';
}

export interface LocalRegistrationPort {
  register(
    input: RegistrationInput,
    ip: string,
    browserBinding?: string,
  ): Promise<RegisteredLocalAccount>;
  /** Returns a session only for a Verification Sign-in (ADR-0054). */
  verify(
    token: string,
    ip: string,
    browserBinding?: string,
    /** The registration password, for a token that needs it (ADR-0123). */
    password?: string,
  ): Promise<IssuedSession | undefined>;
  resend(email: string, ip: string, browserBinding?: string): Promise<void>;
}

export const LOCAL_REGISTRATION = Symbol('LOCAL_REGISTRATION');
