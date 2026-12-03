export interface UserAssertionReplayMarkerPort {
  /** The authority that also governs reserve's absolute marker expiry. */
  currentTimeSeconds(): Promise<number>;
  reserve(input: {
    readonly organizationId: string;
    readonly environment: 'production' | 'sandbox';
    readonly jti: string;
    readonly expiresAtSeconds: number;
  }): Promise<boolean>;
}

export const USER_ASSERTION_REPLAY_MARKER = Symbol(
  'USER_ASSERTION_REPLAY_MARKER',
);
