import type { LocalAccountStatus } from '@/modules/auth/local-credentials/public/local-auth';

/**
 * Which operator status acts a User Account in each status admits
 * (ADR-0158, ADR-0209, ADR-0210). `closed` is terminal: disable and restore
 * refuse it, so closure cannot be undone through the reversible pair.
 */
export type StatusActDecision = 'apply' | 'unchanged' | 'refuse';

export function disableDecision(status: LocalAccountStatus): StatusActDecision {
  if (status === 'closed') return 'refuse';
  return status === 'disabled' ? 'unchanged' : 'apply';
}

/**
 * Restore reverses a disable and nothing else: a `pending_verification`
 * account has not proven its email, and restoring it would skip that proof.
 * A disabled account is restorable only when it holds Email Verification
 * Proof: status alone is not evidence, since a disable collapses verified
 * and unverified accounts alike (ADR-0272, #2216).
 */
export function restoreDecision(
  status: LocalAccountStatus,
  emailVerifiedAt: Date | null,
): 'apply' | 'unchanged' | 'refuse' | 'unverified' {
  if (status === 'active') return 'unchanged';
  if (status !== 'disabled') return 'refuse';
  return emailVerifiedAt === null ? 'unverified' : 'apply';
}

export type CloseDecision = 'close' | 'unchanged' | 'refuse_own_account';

/**
 * An operator never closes their own account: self-closure goes through the
 * re-authenticated route (#654). Any other status can be closed.
 */
export function closeDecision(target: {
  readonly status: LocalAccountStatus;
  readonly isActor: boolean;
}): CloseDecision {
  if (target.isActor) return 'refuse_own_account';
  return target.status === 'closed' ? 'unchanged' : 'close';
}

/**
 * The recovery path for a disabled account with no Email Verification Proof:
 * only such an account is reopened to pending verification, where the ordinary
 * resend and verify flow can prove the email. An account that already holds
 * proof belongs to restore, and a closed one is terminal (ADR-0272).
 */
export function reopenVerificationDecision(
  status: LocalAccountStatus,
  emailVerifiedAt: Date | null,
): 'apply' | 'refuse' {
  return status === 'disabled' && emailVerifiedAt === null ? 'apply' : 'refuse';
}
