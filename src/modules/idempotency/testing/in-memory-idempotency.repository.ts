import type {
  CompleteIdempotencyInput,
  CompletedIdempotencyReplay,
  HasCompletedIdempotencyMatchInput,
  IdempotencyAttemptInput,
  IdempotencyRepositoryPort,
  IdempotencyReservation,
  ReserveIdempotencyInput,
} from '@/modules/idempotency/application/idempotency-repository.port';

interface StoredIdempotencyRecord {
  fingerprintHex: string;
  requestId: string;
  state: 'pending' | 'completed' | 'failed';
  responseBody?: unknown;
  meteringEvidence?: unknown;
  expiresAt: Date;
  responseStatus?: number;
}

/**
 * A test double for the durable idempotency store, shared by the HTTP specs
 * that need a real request to run the full chain without a database.
 */
export class InMemoryIdempotencyRepository
  implements IdempotencyRepositoryPort
{
  private readonly records = new Map<string, StoredIdempotencyRecord>();

  /** `clock` returns epoch milliseconds; a spec injects one to move time. */
  constructor(private readonly clock: () => number = Date.now) {}

  private recordKey(input: {
    readonly organizationId: string | null;
    readonly operation: string;
    readonly actorScope?: string;
    readonly idempotencyKey: string;
  }): string {
    return `${input.organizationId}:${input.operation}:${input.actorScope ?? ''}:${input.idempotencyKey}`;
  }

  reserve(input: ReserveIdempotencyInput): Promise<IdempotencyReservation> {
    const key = this.recordKey(input);
    const existing = this.records.get(key);
    const now = new Date(this.clock());
    if (existing === undefined) {
      this.records.set(key, {
        fingerprintHex: input.fingerprintHex,
        requestId: input.requestId,
        state: 'pending',
        expiresAt: input.expiresAt,
      });
      return Promise.resolve({ kind: 'claimed', requestId: input.requestId });
    }
    if (existing.expiresAt.getTime() <= now.getTime()) {
      // Reclaim expired record.
      existing.fingerprintHex = input.fingerprintHex;
      existing.requestId = input.requestId;
      existing.state = 'pending';
      existing.responseBody = undefined;
      delete existing.meteringEvidence;
      delete existing.responseStatus;
      existing.expiresAt = input.expiresAt;
      return Promise.resolve({ kind: 'claimed', requestId: input.requestId });
    }
    if (existing.fingerprintHex !== input.fingerprintHex) {
      return Promise.resolve({ kind: 'conflict', reason: 'fingerprint' });
    }
    if (existing.state === 'pending') {
      return Promise.resolve({ kind: 'conflict', reason: 'pending' });
    }
    if (existing.state === 'failed') {
      existing.state = 'pending';
      existing.requestId = input.requestId;
      existing.responseBody = undefined;
      delete existing.meteringEvidence;
      delete existing.responseStatus;
      existing.expiresAt = input.expiresAt;
      return Promise.resolve({ kind: 'claimed', requestId: input.requestId });
    }
    return Promise.resolve({
      kind: 'replay',
      responseStatus: existing.responseStatus ?? 200,
      responseBody: existing.responseBody,
    });
  }

  findCompletedMatch(
    input: HasCompletedIdempotencyMatchInput,
  ): Promise<CompletedIdempotencyReplay | undefined> {
    const key = this.recordKey(input);
    const existing = this.records.get(key);
    return Promise.resolve(
      existing !== undefined &&
        existing.expiresAt.getTime() > this.clock() &&
        existing.state === 'completed' &&
        existing.fingerprintHex === input.fingerprintHex
        ? {
            responseStatus: existing.responseStatus ?? 200,
            responseBody: existing.responseBody,
          }
        : undefined,
    );
  }

  async complete(input: CompleteIdempotencyInput): Promise<unknown> {
    const key = this.recordKey(input);
    const existing = this.records.get(key);
    if (
      existing?.state === 'pending' &&
      existing.requestId === input.requestId
    ) {
      // Mirrors the Postgres completion (#2411): the feature write runs
      // before the record completes, and its failure leaves the record
      // pending for the storage layer to mark failed. There is no
      // transaction here, so the feature receives no client.
      const replacement = await input.inCompletionTransaction?.(
        undefined,
        input.requestId,
      );
      existing.state = 'completed';
      // Mirror the Postgres jsonb round-trip: stored Dates read back as
      // ISO strings, exactly as a durable replay delivers them.
      const responseBody =
        replacement === undefined ? input.responseBody : replacement;
      existing.responseBody =
        responseBody === undefined
          ? undefined
          : JSON.parse(JSON.stringify(responseBody));
      existing.meteringEvidence = input.meteringEvidence;
      existing.responseStatus = input.responseStatus;
      return replacement;
    }
    // A lost-commit retry: Postgres returns the stored body when the record
    // was completed by this request, so the double does too.
    return existing?.state === 'completed' &&
      existing.requestId === input.requestId
      ? existing.responseBody
      : undefined;
  }

  markFailed(input: IdempotencyAttemptInput): Promise<void> {
    const key = this.recordKey(input);
    const existing = this.records.get(key);
    if (
      existing?.state === 'pending' &&
      existing.requestId === input.requestId
    ) {
      existing.state = 'failed';
      delete existing.meteringEvidence;
    }
    return Promise.resolve();
  }

  delete(input: IdempotencyAttemptInput): Promise<void> {
    const key = this.recordKey(input);
    const existing = this.records.get(key);
    if (
      existing?.state === 'pending' &&
      existing.requestId === input.requestId
    ) {
      this.records.delete(key);
    }
    return Promise.resolve();
  }

  cleanupExpired(): Promise<number> {
    const now = new Date(this.clock());
    let count = 0;
    for (const [key, record] of this.records) {
      if (record.expiresAt.getTime() <= now.getTime()) {
        this.records.delete(key);
        count += 1;
      }
    }
    return Promise.resolve(count);
  }

  /** Stores a completed record directly, for replay and rollback specs. */
  seedCompleted(input: {
    readonly organizationId: string | null;
    readonly operation: string;
    readonly actorScope?: string;
    readonly idempotencyKey: string;
    readonly requestId: string;
    readonly fingerprintHex: string;
    readonly responseStatus: number;
    readonly responseBody: unknown;
  }): void {
    this.records.set(this.recordKey(input), {
      fingerprintHex: input.fingerprintHex,
      requestId: input.requestId,
      state: 'completed',
      responseBody: input.responseBody,
      expiresAt: new Date(this.clock() + 60_000),
      responseStatus: input.responseStatus,
    });
  }
}
