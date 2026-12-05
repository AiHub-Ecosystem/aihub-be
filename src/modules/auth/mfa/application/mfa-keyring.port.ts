/**
 * Operator access to the stored MFA factors, limited to what key rotation
 * needs: find the rows still sealed under one key, replace a seed in place,
 * and report references per key. It never exposes a user identity or a
 * plaintext seed (ADR-0233).
 */
export interface MfaKeyedFactor {
  readonly factorId: string;
  readonly userId: string;
  readonly keyId: string;
  readonly ciphertext: string;
}

export interface MfaKeyReference {
  readonly keyId: string;
  readonly pending: number;
  readonly enabled: number;
}

export interface MfaKeyringRepositoryPort {
  close(): Promise<void>;
  /** Pending and enabled factors not sealed under `keyId`, by factor ID. */
  listFactorsOutsideKey(input: {
    readonly keyId: string;
    readonly afterFactorId: string;
    readonly limit: number;
  }): Promise<readonly MfaKeyedFactor[]>;
  /**
   * Writes the replacement only if the row still holds the read factor ID,
   * key ID, and ciphertext. True means exactly that row was replaced; a
   * removal, re-enrolment, or another worker's write leaves it false.
   */
  resealFactor(input: {
    readonly factorId: string;
    readonly sourceKeyId: string;
    readonly sourceCiphertext: string;
    readonly keyId: string;
    readonly ciphertext: string;
  }): Promise<boolean>;
  countFactorsOutsideKey(keyId: string): Promise<number>;
  keyReferences(): Promise<readonly MfaKeyReference[]>;
}
