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

export const PROTECTED_EMAIL_KINDS: readonly EmailDeliveryKind[] =
  EMAIL_DELIVERY_KINDS.filter(
    (kind) =>
      EMAIL_KIND_POLICIES[kind].priorityTier <= LOWEST_PROTECTED_PRIORITY_TIER,
  );

export const ROUTINE_EMAIL_KINDS: readonly EmailDeliveryKind[] =
  EMAIL_DELIVERY_KINDS.filter((kind) => !PROTECTED_EMAIL_KINDS.includes(kind));

export function isProtectedEmailKind(kind: string | undefined): boolean {
  return PROTECTED_EMAIL_KINDS.some((protectedKind) => protectedKind === kind);
}

export interface EmailWalPendingCounts {
  /** Every request held, protected and routine. */
  readonly pending: number;
  /** Routine requests among them. */
  readonly routine: number;
}

/**
 * How many more requests of one class may be admitted; zero or less means
 * wait. A protected request may take any free position; a routine one never
 * takes the 50 reserved positions.
 */
export function freeEmailWalPositions(
  counts: EmailWalPendingCounts,
  protectedKind: boolean,
): number {
  const free = MAX_PENDING_EMAIL_REQUESTS - counts.pending;
  return protectedKind
    ? free
    : Math.min(free, MAX_ROUTINE_PENDING_EMAIL_REQUESTS - counts.routine);
}
