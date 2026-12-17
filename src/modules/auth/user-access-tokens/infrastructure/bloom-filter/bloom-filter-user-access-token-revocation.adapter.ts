import {
  type ActiveRevocationRecord,
  type UserAccessTokenRevocationRecordPort,
} from '@/modules/auth/user-access-tokens/application/user-access-token-revocation-record.port';
import {
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { type Static, Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { recordRedisUnavailable } from '@/common/observability/metrics/redis-unavailable-metric';
import { InProcessBloomFilter } from './in-process-bloom-filter';
import { recordRevocationSubscriberState } from './revocation-subscriber-health-metric';

export const REVOCATION_CHANNEL_DEFAULT = 'aihub:auth:token-revocations';

export interface RedisPublisherPort {
  publish(channel: string, message: string): Promise<unknown>;
}

export interface RedisSubscriberPort {
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface BloomFilterRevocationAdapterOptions {
  readonly underlying: UserAccessTokenRevocationRecordPort;
  readonly bloomFilter?: InProcessBloomFilter | undefined;
  readonly redisPublisher?: RedisPublisherPort | undefined;
  readonly redisSubscriber?: RedisSubscriberPort | undefined;
  readonly checkStoreReady?: ((timeoutMs: number) => Promise<void>) | undefined;
  readonly channel?: string | undefined;
}

const RevocationMessageSchema = Type.Object({
  issuer: Type.String(),
  jti: Type.String(),
  effectiveExpiresAt: Type.Optional(Type.String()),
});
type RevocationMessage = Static<typeof RevocationMessageSchema>;

// A failed boot seed retries filter synchronization without delaying auth reads.
// Bounded so a down database is not hammered.
const SEED_RETRY_DELAY_MS = 10_000;
const SEED_FIRST_RETRY_DELAY_MS = 2_000;
const SEED_POOL_READINESS_TIMEOUT_MS = 750;

// #1997: ioredis resubscribes a connection that once subscribed, but a
// SUBSCRIBE that never landed has no such memory. Retry it a bounded number of
// times, then stay down and let the authoritative store answer.
const SUBSCRIBE_RETRY_DELAY_MS = 5_000;
const SUBSCRIBE_MAX_ATTEMPTS = 5;

// A pending unsubscribe waits in ioredis's offline queue while Redis is down;
// bound it so shutdown does not outlive its grace period (#2033).
export const REVOCATION_UNSUBSCRIBE_SHUTDOWN_TIMEOUT_MS = 1_000;

function safeErrorDiagnostic(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'type=UnknownError';
  }

  const value = error as Error & { readonly code?: unknown };
  const type = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)
    ? error.name
    : 'UnknownError';
  const code =
    typeof value.code === 'string' &&
    /^[A-Z0-9][A-Z0-9_]{0,31}$/.test(value.code)
      ? ` code=${value.code}`
      : '';
  return `type=${type}${code}`;
}

export class BloomFilterUserAccessTokenRevocationAdapter
  implements
    UserAccessTokenRevocationRecordPort,
    OnApplicationBootstrap,
    OnModuleDestroy
{
  private readonly logger = new Logger(
    BloomFilterUserAccessTokenRevocationAdapter.name,
  );
  private readonly underlying: UserAccessTokenRevocationRecordPort;
  private readonly bloomFilter: InProcessBloomFilter;
  private readonly redisPublisher: RedisPublisherPort | undefined;
  private readonly redisSubscriber: RedisSubscriberPort | undefined;
  private readonly checkStoreReady:
    | ((timeoutMs: number) => Promise<void>)
    | undefined;
  private readonly channel: string;
  private subscribed: boolean;
  private everSubscribed = false;
  private subscribeAttempts = 0;
  private subscribeRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private seeded = false;
  private seedRetried = false;
  private seedReady: Promise<number> | undefined;
  private subscriberReady: Promise<void> | undefined;
  private seedRetryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: BloomFilterRevocationAdapterOptions) {
    this.underlying = options.underlying;
    this.bloomFilter = options.bloomFilter ?? new InProcessBloomFilter();
    this.redisPublisher = options.redisPublisher;
    this.redisSubscriber = options.redisSubscriber;
    this.checkStoreReady = options.checkStoreReady;
    this.channel = options.channel ?? REVOCATION_CHANNEL_DEFAULT;
    this.subscribed = options.redisSubscriber === undefined;

    if (this.redisSubscriber) {
      this.subscriberReady = this.setupSubscriber();
    }
  }

  onApplicationBootstrap(): void {
    void this.startSeed();
  }

  get isSubscribed(): boolean {
    return this.subscribed;
  }

  get isSeeded(): boolean {
    return this.seeded;
  }

  async seed(now: Date = new Date()): Promise<number> {
    if (typeof this.underlying.listActiveRevocations !== 'function') {
      this.seeded = true;
      return 0;
    }
    try {
      if (this.checkStoreReady) {
        await this.checkStoreReady(SEED_POOL_READINESS_TIMEOUT_MS);
      }
      const active = await this.underlying.listActiveRevocations(now);
      for (const record of active) {
        this.bloomFilter.add(this.buildKey(record.issuer, record.jti));
      }
      this.seeded = true;
      if (this.seedRetryTimer !== undefined) {
        clearTimeout(this.seedRetryTimer);
        this.seedRetryTimer = undefined;
      }
      if (this.seedRetried) {
        this.logger.log(
          `Revocation filter seeded after retry with ${active.length} active record(s)`,
        );
      }
      return active.length;
    } catch (error) {
      this.seeded = false;
      const message = `Failed to seed token revocations from underlying store (${safeErrorDiagnostic(error)})`;
      if (this.seedRetried) {
        this.logger.error(message);
      } else {
        this.logger.warn(message);
      }
      // The failure is usually a cold connection pool at boot; a bounded
      // retry restores filter synchronization without changing auth decisions.
      this.scheduleSeedRetry();
      return 0;
    }
  }

  private scheduleSeedRetry(): void {
    if (this.seedRetryTimer !== undefined) return;
    const delayMs = this.seedRetried
      ? SEED_RETRY_DELAY_MS
      : SEED_FIRST_RETRY_DELAY_MS;
    this.seedRetried = true;
    this.seedRetryTimer = setTimeout(() => {
      this.seedRetryTimer = undefined;
      void this.seed().catch(() => undefined);
    }, delayMs);
    this.seedRetryTimer.unref();
  }

  private async startSeed(): Promise<number> {
    this.seedReady ??= this.seed();
    return this.seedReady;
  }

  async init(now?: Date): Promise<void> {
    if (now !== undefined) {
      await this.seed(now);
    } else {
      await this.startSeed();
    }
    if (this.subscriberReady) {
      await this.subscriberReady;
    }
  }

  async isRevoked(input: {
    readonly issuer: string;
    readonly jti: string;
    readonly now: Date;
  }): Promise<boolean> {
    // A local miss cannot prove that this instance received every revocation.
    return this.underlying.isRevoked(input);
  }

  async revoke(input: {
    readonly issuer: string;
    readonly jti: string;
    readonly effectiveExpiresAt: Date;
  }): Promise<void> {
    // Write to authoritative store first
    await this.underlying.revoke(input);

    const key = this.buildKey(input.issuer, input.jti);
    this.bloomFilter.add(key);

    if (this.redisPublisher) {
      try {
        const payload: RevocationMessage = {
          issuer: input.issuer,
          jti: input.jti,
          effectiveExpiresAt: input.effectiveExpiresAt.toISOString(),
        };
        await this.redisPublisher.publish(
          this.channel,
          JSON.stringify(payload),
        );
      } catch {
        this.logger.error('Failed to broadcast token revocation');
        recordRedisUnavailable('token_revocation');
      }
    }
  }

  async listActiveRevocations(
    now: Date = new Date(),
  ): Promise<readonly ActiveRevocationRecord[]> {
    return this.underlying.listActiveRevocations(now);
  }

  async close(): Promise<void> {
    if (this.seedRetryTimer !== undefined) {
      clearTimeout(this.seedRetryTimer);
      this.seedRetryTimer = undefined;
    }
    if (this.subscribeRetryTimer !== undefined) {
      clearTimeout(this.subscribeRetryTimer);
      this.subscribeRetryTimer = undefined;
    }
    if (this.redisSubscriber) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve()
            .then(async () => this.redisSubscriber?.unsubscribe(this.channel))
            .catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(
              resolve,
              REVOCATION_UNSUBSCRIBE_SHUTDOWN_TIMEOUT_MS,
            );
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        // Disconnect independently of the unsubscribe outcome (#2033).
        this.disconnectRedis(this.redisSubscriber);
      }
    }
    if (this.redisPublisher) {
      this.disconnectRedis(this.redisPublisher);
    }
  }

  private disconnectRedis(
    client: RedisPublisherPort | RedisSubscriberPort,
  ): void {
    if (
      'disconnect' in client &&
      typeof (client as { disconnect?: unknown }).disconnect === 'function'
    ) {
      try {
        (client as { disconnect: () => void }).disconnect();
      } catch {
        // Suppress disconnect error on shutdown.
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }

  private buildKey(issuer: string, jti: string): string {
    return JSON.stringify([issuer, jti]);
  }

  private async setupSubscriber(): Promise<void> {
    if (!this.redisSubscriber) return;

    // #1997: ioredis re-issues SUBSCRIBE for a remembered subscriber inside
    // `readyHandler`, then sets the status to `ready`, so this event is the
    // recovery edge for an ordinary client. It was missing: after one error
    // `subscribed` stayed false for the life of the process and nothing
    // reported that the subscription had come back.
    this.redisSubscriber.on('ready', () => {
      // Only a connection that already had the subscription can recover it;
      // the first `ready` precedes the SUBSCRIBE acknowledgement.
      if (this.subscribed || !this.everSubscribed) return;
      this.subscribed = true;
      recordRevocationSubscriberState(true);
      this.logger.log('Token revocation Redis subscription restored');
    });

    this.redisSubscriber.on('message', (...args: unknown[]) => {
      const channel = typeof args[0] === 'string' ? args[0] : '';
      const message = typeof args[1] === 'string' ? args[1] : '';
      if (channel !== this.channel) return;
      try {
        const parsed: unknown = JSON.parse(message);
        if (Value.Check(RevocationMessageSchema, parsed)) {
          this.bloomFilter.add(this.buildKey(parsed.issuer, parsed.jti));
        }
      } catch {
        // Ignore malformed broadcast messages
      }
    });

    this.redisSubscriber.on('error', () => {
      this.subscribed = false;
      recordRevocationSubscriberState(false);
      this.logger.error('Token revocation Redis subscriber connection error');
      recordRedisUnavailable('token_revocation');
    });

    recordRevocationSubscriberState(false);
    await this.trySubscribe();
  }

  private async trySubscribe(): Promise<void> {
    if (!this.redisSubscriber || this.subscribed) return;

    this.subscribeAttempts += 1;
    try {
      await this.redisSubscriber.subscribe(this.channel);
      this.subscribed = true;
      this.everSubscribed = true;
      recordRevocationSubscriberState(true);
    } catch {
      this.subscribed = false;
      recordRevocationSubscriberState(false);
      recordRedisUnavailable('token_revocation');
      if (this.subscribeAttempts === 1) {
        this.logger.error('Failed to subscribe to token revocation channel');
      }
      this.scheduleSubscribeRetry();
    }
  }

  private scheduleSubscribeRetry(): void {
    if (this.subscribeRetryTimer !== undefined) return;
    if (this.subscribeAttempts >= SUBSCRIBE_MAX_ATTEMPTS) {
      this.logger.error(
        `Token revocation Redis subscription unavailable after ${this.subscribeAttempts} attempt(s); revocation checks stay on the authoritative store`,
      );
      return;
    }
    this.subscribeRetryTimer = setTimeout(() => {
      this.subscribeRetryTimer = undefined;
      void this.trySubscribe().catch(() => undefined);
    }, SUBSCRIBE_RETRY_DELAY_MS);
    this.subscribeRetryTimer.unref();
  }
}
