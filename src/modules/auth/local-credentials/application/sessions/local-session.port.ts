import type { LoginRequest } from '@/contracts/auth/local-auth';
import type { IssuedSession } from '@/modules/auth/local-credentials/application/session-token-issuers';

export type LoginOutcome =
  | { readonly kind: 'session'; readonly session: IssuedSession }
  | { readonly kind: 'mfa-required' };

export interface LocalSessionPort {
  currentUser(userId: string): Promise<{
    readonly username: string;
    readonly legalAcceptance: {
      readonly current: {
        readonly termsOfService: string;
        readonly privacyPolicy: string;
      };
      readonly accepted: {
        readonly termsOfService: string | null;
        readonly privacyPolicy: string | null;
      };
      readonly requiresAcceptance: boolean;
    };
  }>;
  acceptLegal(
    userId: string,
    input: {
      readonly termsOfServiceVersion?: string;
      readonly privacyPolicyVersion?: string;
    },
  ): Promise<Awaited<ReturnType<LocalSessionPort['currentUser']>>>;
  login(input: LoginRequest, ip: string): Promise<LoginOutcome>;
  refresh(rawToken: string | undefined, ip: string): Promise<IssuedSession>;
  logout(rawToken: string | undefined): Promise<void>;
}

export class RefreshRotationCommittedError extends Error {
  constructor() {
    super('refresh rotation committed before access-token issuance');
    this.name = 'RefreshRotationCommittedError';
  }
}

export const LOCAL_SESSION = Symbol('LOCAL_SESSION');
