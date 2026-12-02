import {
  EMAIL_DELIVERY_KINDS,
  EMAIL_KIND_POLICIES,
  type EmailDeliveryKind,
} from '@/modules/auth/email-delivery/application/email-kind-handler.registry';

/**
 * Every request the WAL consumer holds: waiting for a batch, in one, or on a
 * retry timer. The bound keeps backlog recovery from growing process memory.
 */
export const MAX_PENDING_EMAIL_REQUESTS = 500;

/**
 * Routine kinds stop short of the ceiling, so retry timers cannot take the
 * last positions from password-reset, verification and MFA email (#2005).
 */
export const MAX_ROUTINE_PENDING_EMAIL_REQUESTS = 450;

/** Tiers 0-2 of ADR-0117/ADR-0120: reset, verification, account security notices. */
const LOWEST_PROTECTED_PRIORITY_TIER = 2;

export type EmailWalAdmissionClass = 'password_reset' | 'protected' | 'routine';

export const EMAIL_WAL_ADMISSION_KINDS = {
  password_reset: ['password_reset_email'],
  protected: EMAIL_DELIVERY_KINDS.filter(
    (kind) =>
      kind !== 'password_reset_email' &&
      EMAIL_KIND_POLICIES[kind].priorityTier <= LOWEST_PROTECTED_PRIORITY_TIER,
  ),
  routine: EMAIL_DELIVERY_KINDS.filter(
    (kind) =>
      EMAIL_KIND_POLICIES[kind].priorityTier > LOWEST_PROTECTED_PRIORITY_TIER,
  ),
} as const satisfies Record<
  EmailWalAdmissionClass,
  readonly EmailDeliveryKind[]
>;

export function emailWalAdmissionClass(
  kind: string | undefined,
): EmailWalAdmissionClass {
  if (kind === 'password_reset_email') return 'password_reset';
  return EMAIL_WAL_ADMISSION_KINDS.protected.some(
    (protectedKind) => protectedKind === kind,
  )
    ? 'protected'
    : 'routine';
}

export interface EmailWalPendingCounts {
  /** Every request held, protected and routine. */
  readonly pending: number;
  /** Routine requests among them. */
  readonly routine: number;
}

/**
 * How many more requests of one class may be admitted; zero or less means
 * wait. Keep the last position for password reset when other kinds fill their
 * positions with retries. Routine work also keeps its own lower ceiling.
 */
export function freeEmailWalPositions(
  counts: EmailWalPendingCounts,
  admissionClass: EmailWalAdmissionClass,
): number {
  const free = MAX_PENDING_EMAIL_REQUESTS - counts.pending;
  if (admissionClass === 'password_reset') return free;
  const nonResetFree = free - 1;
  return admissionClass === 'routine'
    ? Math.min(
        nonResetFree,
        MAX_ROUTINE_PENDING_EMAIL_REQUESTS - counts.routine,
      )
    : nonResetFree;
}
