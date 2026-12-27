import { randomBytes } from 'node:crypto';

import { Argon2PasswordHasher } from './local-credentials/infrastructure/argon2-password.hasher';
import {
  consumeRecoveryCodesInTransaction,
  invalidateFactorAndPasswordInTransaction,
  invalidatePasswordInTransaction,
  lockAccountForSecurityJournalReplay,
} from './shared/infrastructure/persistence/security-journal-account-replay';
import { disableUserAccountInTransaction } from './shared/infrastructure/user-account-status-transaction';

export function createSecurityJournalAccountReplay(): {
  readonly hashUnusablePassword: () => Promise<string>;
  readonly lockAccount: typeof lockAccountForSecurityJournalReplay;
  readonly disable: typeof disableUserAccountInTransaction;
  readonly invalidatePassword: typeof invalidatePasswordInTransaction;
  readonly invalidateFactorAndPassword: typeof invalidateFactorAndPasswordInTransaction;
  readonly consumeRecoveryCodes: typeof consumeRecoveryCodesInTransaction;
} {
  const hasher = new Argon2PasswordHasher();
  return {
    hashUnusablePassword: async () =>
      await hasher.hash(randomBytes(32).toString('base64url')),
    lockAccount: lockAccountForSecurityJournalReplay,
    disable: disableUserAccountInTransaction,
    invalidatePassword: invalidatePasswordInTransaction,
    invalidateFactorAndPassword: invalidateFactorAndPasswordInTransaction,
    consumeRecoveryCodes: consumeRecoveryCodesInTransaction,
  };
}
