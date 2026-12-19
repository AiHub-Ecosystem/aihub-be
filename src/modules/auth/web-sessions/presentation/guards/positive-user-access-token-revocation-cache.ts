const MAX_CACHED_REVOKED_TOKENS = 10_000;

export class PositiveUserAccessTokenRevocationCache {
  private readonly entries = new Map<string, number>();

  has(input: {
    readonly issuer: string;
    readonly jti: string;
    readonly now: Date;
  }): boolean {
    const key = this.key(input.issuer, input.jti);
    const validUntil = this.entries.get(key);
    if (validUntil === undefined) return false;
    if (validUntil <= input.now.getTime()) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  remember(input: {
    readonly issuer: string;
    readonly jti: string;
    readonly validUntil: Date;
    readonly now: Date;
  }): void {
    const key = this.key(input.issuer, input.jti);
    const validUntil = input.validUntil.getTime();
    if (validUntil <= input.now.getTime()) {
      this.entries.delete(key);
      return;
    }
    if (this.entries.has(key)) {
      this.entries.set(key, validUntil);
      return;
    }
    if (this.entries.size >= MAX_CACHED_REVOKED_TOKENS) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, validUntil);
  }

  private key(issuer: string, jti: string): string {
    return JSON.stringify([issuer, jti]);
  }
}
