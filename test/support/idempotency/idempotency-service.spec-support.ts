import type {
  CompleteIdempotencyInput,
  HasCompletedIdempotencyMatchInput,
  IdempotencyAttemptInput,
  IdempotencyRepositoryPort,
  IdempotencyReservation,
  ReserveIdempotencyInput,
} from '@/modules/idempotency/application/idempotency-repository.port';

export class FakeRepository implements IdempotencyRepositoryPort {
  nextReservations: IdempotencyReservation[] = [];
  reserved: ReserveIdempotencyInput[] = [];
  completed: CompleteIdempotencyInput[] = [];
  failed: IdempotencyAttemptInput[] = [];
  deleted: IdempotencyAttemptInput[] = [];
  completedMatch: { responseStatus: number; responseBody: unknown } | undefined;
  completedMatchInputs: HasCompletedIdempotencyMatchInput[] = [];

  reserve(input: ReserveIdempotencyInput): Promise<IdempotencyReservation> {
    this.reserved.push(input);
    return Promise.resolve(
      this.nextReservations.shift() ?? {
        kind: 'claimed',
        requestId: input.requestId,
      },
    );
  }

  complete(input: CompleteIdempotencyInput): Promise<void> {
    this.completed.push(input);
    return Promise.resolve();
  }

  markFailed(input: IdempotencyAttemptInput): Promise<void> {
    this.failed.push(input);
    return Promise.resolve();
  }

  delete(input: IdempotencyAttemptInput): Promise<void> {
    this.deleted.push(input);
    return Promise.resolve();
  }

  cleanupExpired(_cutoff?: Date, _batchSize?: number): Promise<number> {
    return Promise.resolve(0);
  }

  findCompletedMatch(
    input: HasCompletedIdempotencyMatchInput,
  ): Promise<{ responseStatus: number; responseBody: unknown } | undefined> {
    this.completedMatchInputs.push(input);
    return Promise.resolve(this.completedMatch);
  }
}

export class AtomicRepository implements IdempotencyRepositoryPort {
  private claimed = false;
  completeCount = 0;

  async reserve(
    input: ReserveIdempotencyInput,
  ): Promise<IdempotencyReservation> {
    if (this.claimed) {
      return { kind: 'conflict', reason: 'pending' };
    }
    this.claimed = true;
    return { kind: 'claimed', requestId: input.requestId };
  }

  complete(_input: CompleteIdempotencyInput): Promise<void> {
    this.completeCount += 1;
    return Promise.resolve();
  }

  markFailed(_input: IdempotencyAttemptInput): Promise<void> {
    return Promise.resolve();
  }

  delete(_input: IdempotencyAttemptInput): Promise<void> {
    return Promise.resolve();
  }

  cleanupExpired(_cutoff?: Date, _batchSize?: number): Promise<number> {
    return Promise.resolve(0);
  }
}

// `timeoutMs` is the response deadline and, doubled, the hard deadline. A test
// that needs the response deadline to fire first and the hard one not to (a
// background completion) must leave a gap a loaded CI runner cannot overtake;
// 5 ms against 10 ms did not (#1448).
export function input(requestId = 'req_1', timeoutMs = 50) {
  return {
    organizationId: 'org_acme',
    operation: 'writing.task1.grade' as const,
    environment: 'production' as const,
    idempotencyKey: 'grade-1',
    actorId: 'user_1',
    requestBody: { answer: 'hello' },
    requestId,
    timeoutMs,
    signal: new AbortController().signal,
    deadlineAt: new Date(Date.now() + timeoutMs),
  };
}

export async function withFakeTimers(run: () => Promise<void>): Promise<void> {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-11-03T00:00:00.000Z'));
  try {
    await run();
  } finally {
    jest.useRealTimers();
  }
}
