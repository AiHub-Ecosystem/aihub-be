import { AppError } from '@/common/errors/app-error';
import {
  backgroundWorkSettled,
  backgroundWorkStarted,
} from '@/common/http/runtime/background-work-tracker';
import type { PasswordHasherPort } from '@/modules/auth/local-credentials/application/password-hasher.port';
import type { AuthMfaServicePort } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import {
  authCallerGroup,
  checkAuthRateLimits,
  enforceAuthRateLimits,
} from '@/modules/auth/rate-limit/public/auth-rate-limit';
import type { AuthClock } from '@/modules/auth/shared/application/auth-clock';
import { invalidUserAccessToken } from '@/modules/auth/shared/application/local-auth-errors';
import type {
  EraseUserAccountPort,
  UserAccountErasureResult,
} from '@/modules/auth/shared/application/user-account-erasure.port';
import type {
  CloseOwnAccountInput,
  CloseOwnAccountPort,
  CloseOwnAccountStore,
} from './close-own-account.port';
import type { UserAccountRepositoryPort } from './user-account.port';

// Keep the closure response inside the edge timeout while erasure settles.
const ERASURE_RESPONSE_BUDGET_MS = 45_000;

function invalidClosureProof(): AppError {
  return new AppError({
    code: 'AUTH_CREDENTIALS_INVALID',
    message: 'Password or second factor is invalid',
    retryable: false,
  });
}

export class CloseOwnAccount implements CloseOwnAccountPort {
  constructor(
    private readonly accounts: Pick<
      UserAccountRepositoryPort,
      'findLoginIdentityByUserId'
    >,
    private readonly passwords: PasswordHasherPort,
    private readonly mfa: Pick<AuthMfaServicePort, 'loginProof'>,
    private readonly rateLimiter: AuthRateLimiterPort,
    private readonly store: CloseOwnAccountStore,
    private readonly erasure: Pick<EraseUserAccountPort, 'erase'>,
    private readonly clock: AuthClock,
    private readonly reportIncomplete: (
      userId: string,
      requestId: string,
      result?: UserAccountErasureResult | 'in_progress',
    ) => void,
  ) {}

  async close(input: CloseOwnAccountInput): Promise<'erased' | 'incomplete'> {
    if (!(await this.store.hasLiveSession(input, this.clock.now()))) {
      throw invalidUserAccessToken();
    }
    const limits = [
      {
        scope: 'account_closure_user',
        key: input.userId,
        limit: 5,
        windowMs: 15 * 60_000,
      },
      {
        scope: 'account_closure_ip',
        key: authCallerGroup(input.ip),
        limit: 20,
        windowMs: 5 * 60_000,
      },
    ] as const;
    await checkAuthRateLimits(this.rateLimiter, limits);
    const rejectProof = async (): Promise<never> => {
      await enforceAuthRateLimits(this.rateLimiter, limits);
      throw invalidClosureProof();
    };

    const identity = await this.accounts.findLoginIdentityByUserId(
      input.userId,
    );
    if (identity?.status !== 'active') throw invalidUserAccessToken();
    if (
      !(await this.passwords.verify(
        input.currentPassword,
        identity.passwordHash,
      ))
    ) {
      return rejectProof();
    }
    const mfa = await this.mfa.loginProof(input.userId, input.mfaCode);
    if (mfa.kind === 'required') throw invalidClosureProof();
    if (mfa.kind === 'invalid') return rejectProof();

    const result = await this.store.close({
      userId: input.userId,
      sessionId: input.sessionId,
      proofKeyJkt: input.proofKeyJkt,
      passwordHash: identity.passwordHash,
      ...(mfa.kind === 'proved' ? { mfaProof: mfa.proof } : {}),
      requestId: input.requestId,
      now: () => this.clock.now(),
    });
    if (result.kind === 'invalid_session') throw invalidUserAccessToken();
    if (result.kind === 'invalid_proof') return rejectProof();
    if (result.kind === 'sole_owner') {
      throw new AppError({
        code: 'AUTH_ACCOUNT_CLOSURE_SOLE_OWNER',
        message: 'Transfer ownership before closing this User Account',
        details: { organizations: result.organizations },
        retryable: false,
      });
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    backgroundWorkStarted();
    const erasure = this.erasure
      .erase(input.userId)
      .catch(() => undefined)
      .then((outcome) => {
        if (outcome?.kind === 'erased') return 'erased' as const;
        this.reportIncomplete(input.userId, input.requestId, outcome);
        return 'incomplete' as const;
      })
      .finally(backgroundWorkSettled);
    try {
      const result = await Promise.race([
        erasure,
        new Promise<'in_progress'>((resolve) => {
          timer = setTimeout(
            () => resolve('in_progress'),
            ERASURE_RESPONSE_BUDGET_MS,
          );
        }),
      ]);
      if (result !== 'in_progress') return result;
      this.reportIncomplete(input.userId, input.requestId, result);
      return 'incomplete';
    } finally {
      clearTimeout(timer);
    }
  }
}
