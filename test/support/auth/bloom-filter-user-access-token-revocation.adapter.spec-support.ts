import type { UserAccessTokenRevocationRecordPort } from '@/modules/auth/user-access-tokens/application/user-access-token-revocation-record.port';
import { BloomFilterUserAccessTokenRevocationAdapter } from '@/modules/auth/user-access-tokens/infrastructure/bloom-filter/bloom-filter-user-access-token-revocation.adapter';
import { InProcessBloomFilter } from '@/modules/auth/user-access-tokens/infrastructure/bloom-filter/in-process-bloom-filter';

export class RecordingRevocationAdapter
  implements UserAccessTokenRevocationRecordPort
{
  readonly isRevokedCalls: Array<{
    readonly issuer: string;
    readonly jti: string;
    readonly now: Date;
  }> = [];
  readonly revokeCalls: Array<{
    readonly issuer: string;
    readonly jti: string;
    readonly effectiveExpiresAt: Date;
  }> = [];
  readonly revokedSet = new Set<string>();

  async revoke(input: {
    readonly issuer: string;
    readonly jti: string;
    readonly effectiveExpiresAt: Date;
  }): Promise<void> {
    this.revokeCalls.push(input);
    this.revokedSet.add(JSON.stringify([input.issuer, input.jti]));
  }

  async isRevoked(input: {
    readonly issuer: string;
    readonly jti: string;
    readonly now: Date;
  }): Promise<boolean> {
    this.isRevokedCalls.push(input);
    return this.revokedSet.has(JSON.stringify([input.issuer, input.jti]));
  }

  async listActiveRevocations(
    now: Date = new Date(),
  ): Promise<readonly { readonly issuer: string; readonly jti: string }[]> {
    const active: Array<{ readonly issuer: string; readonly jti: string }> = [];
    for (const call of this.revokeCalls) {
      if (call.effectiveExpiresAt >= now) {
        active.push({ issuer: call.issuer, jti: call.jti });
      }
    }
    return active;
  }
}

export class FakeRedisClient {
  readonly published: Array<{
    readonly channel: string;
    readonly message: string;
  }> = [];
  readonly subscribedChannels: string[] = [];
  private messageHandler?: (channel: string, message: string) => void;
  private errorHandler?: (error: unknown) => void;
  private readyHandler?: () => void;
  subscribeGate?: Promise<void>;
  unsubscribeGate?: Promise<void>;
  publishError?: Error | undefined;
  subscribeError?: Error | undefined;
  unsubscribeError?: Error | undefined;
  disconnects = 0;

  async publish(channel: string, message: string): Promise<number> {
    if (this.publishError) throw this.publishError;
    this.published.push({ channel, message });
    return 1;
  }

  async subscribe(channel: string): Promise<string> {
    if (this.subscribeGate) await this.subscribeGate;
    if (this.subscribeError) throw this.subscribeError;
    this.subscribedChannels.push(channel);
    return 'OK';
  }

  async unsubscribe(channel: string): Promise<string> {
    if (this.unsubscribeGate) await this.unsubscribeGate;
    if (this.unsubscribeError) throw this.unsubscribeError;
    const idx = this.subscribedChannels.indexOf(channel);
    if (idx !== -1) this.subscribedChannels.splice(idx, 1);
    return 'OK';
  }

  disconnect(): void {
    this.disconnects += 1;
  }

  on(event: string, handler: (...args: unknown[]) => void): void {
    if (event === 'message') {
      this.messageHandler = (channel, message) => handler(channel, message);
    }
    if (event === 'error') {
      this.errorHandler = (error) => handler(error);
    }
    if (event === 'ready') {
      this.readyHandler = () => handler();
    }
  }

  emitMessage(channel: string, message: string): void {
    this.messageHandler?.(channel, message);
  }

  emitError(error: unknown): void {
    this.errorHandler?.(error);
  }

  emitReady(): void {
    this.readyHandler?.();
  }
}
export class BloomRevocationHarness {
  underlying!: RecordingRevocationAdapter;
  bloomFilter!: InProcessBloomFilter;
  mockPublisher!: FakeRedisClient;
  mockSubscriber!: FakeRedisClient;
  adapter!: BloomFilterUserAccessTokenRevocationAdapter;

  async init(): Promise<void> {
    this.underlying = new RecordingRevocationAdapter();
    this.bloomFilter = new InProcessBloomFilter({
      capacity: 10_000,
      falsePositiveRate: 0.00001,
    });
    this.mockPublisher = new FakeRedisClient();
    this.mockSubscriber = new FakeRedisClient();

    this.adapter = new BloomFilterUserAccessTokenRevocationAdapter({
      underlying: this.underlying,
      bloomFilter: this.bloomFilter,
      redisPublisher: this.mockPublisher,
      redisSubscriber: this.mockSubscriber,
    });
    await this.adapter.init();
  }

  async close(): Promise<void> {
    await this.adapter.close();
  }
}
