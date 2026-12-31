export const AUTH_SECURITY_EVENT_NAMES = [
  'refresh_reuse',
  'refresh_grace_reuse',
  'password_reset_completed',
  'login_succeeded',
  'login_failed',
  'verification_sign_in',
  'recovery_codes_regenerated',
  'mfa_seed_unreadable',
] as const;

export type AuthSecurityEventName = (typeof AUTH_SECURITY_EVENT_NAMES)[number];

/**
 * Why a stored TOTP seed could not be read. Bounded so the log and metric
 * labels stay a fixed set; it says nothing about the seed itself.
 */
export type MfaSeedFailureKind = 'unknown_key' | 'unreadable' | 'malformed';

type AuthSecurityEventDetails =
  | {
      readonly event:
        | 'refresh_reuse'
        | 'refresh_grace_reuse'
        | 'password_reset_completed'
        | 'login_succeeded'
        | 'verification_sign_in'
        | 'recovery_codes_regenerated';
      readonly userAccountId: string;
    }
  | { readonly event: 'login_failed'; readonly userAccountId?: string }
  | {
      readonly event: 'mfa_seed_unreadable';
      readonly keyId: string;
      readonly failureKind: MfaSeedFailureKind;
    };

export type AuthSecurityEvent = AuthSecurityEventDetails & {
  readonly occurredAt: Date;
};

export interface AuthSecurityEventRecorderPort {
  record(event: AuthSecurityEvent): void;
}

export const AUTH_SECURITY_EVENT_RECORDER = Symbol(
  'AUTH_SECURITY_EVENT_RECORDER',
);
