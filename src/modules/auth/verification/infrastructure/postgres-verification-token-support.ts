import type {
  VerificationAccountFacts,
  VerificationTokenState,
} from '@/modules/auth/verification/application/verification-decision';
import type { VerificationOutcome } from '@/modules/auth/verification/application/verification-token-repository.port';

export const INVALID: VerificationOutcome = { kind: 'invalid' };
export const VERIFIED: VerificationOutcome = { kind: 'verified' };

type VerificationConsumedReason =
  | 'verified'
  | 'superseded'
  | 'password_attempts';

function isVerificationConsumedReason(
  value: unknown,
): value is VerificationConsumedReason {
  return (
    value === 'verified' ||
    value === 'superseded' ||
    value === 'password_attempts'
  );
}

export interface LockedVerificationAccount extends VerificationAccountFacts {
  readonly id: string;
}

export interface LockedVerificationToken {
  readonly id: string;
  readonly state: VerificationTokenState;
  readonly requiresProof: boolean;
  readonly signInClaimed: boolean;
  readonly browserBindingHash: string | null;
}

export interface LockedVerificationState {
  readonly account: LockedVerificationAccount;
  readonly token: LockedVerificationToken;
  readonly admittedAt: Date;
}

export function readVerificationAccount(
  row: Readonly<Record<string, unknown>> | undefined,
): LockedVerificationAccount | undefined {
  if (
    row === undefined ||
    typeof row['id'] !== 'string' ||
    (row['status'] !== 'pending_verification' && row['status'] !== 'active')
  ) {
    return undefined;
  }
  return { id: row['id'], status: row['status'] };
}

export function readVerificationToken(
  row: Readonly<Record<string, unknown>> | undefined,
  now: Date,
): LockedVerificationToken | undefined {
  if (row === undefined || typeof row['id'] !== 'string') return undefined;

  const expiresAt = row['expires_at'];
  const consumedAt = row['consumed_at'];
  const consumedReason = row['consumed_reason'];
  const browserBindingHash = row['browser_binding_hash'];
  const signedInAt = row['signed_in_at'];
  const requiresProof = row['requires_password'];

  if (
    !(expiresAt instanceof Date) ||
    Number.isNaN(expiresAt.getTime()) ||
    (consumedAt !== null &&
      (!(consumedAt instanceof Date) || Number.isNaN(consumedAt.getTime()))) ||
    (consumedReason !== null &&
      !isVerificationConsumedReason(consumedReason)) ||
    (browserBindingHash !== null && typeof browserBindingHash !== 'string') ||
    (signedInAt !== null && !(signedInAt instanceof Date)) ||
    typeof requiresProof !== 'boolean' ||
    expiresAt.getTime() <= now.getTime()
  ) {
    return undefined;
  }

  const state =
    consumedAt === null && consumedReason === null
      ? 'open'
      : consumedAt instanceof Date && consumedReason === 'verified'
        ? 'verified'
        : 'spent';
  return {
    id: row['id'],
    state,
    requiresProof,
    signInClaimed: signedInAt !== null,
    browserBindingHash,
  };
}
export const PASSWORD_REQUIRED: VerificationOutcome = {
  kind: 'password_required',
};
