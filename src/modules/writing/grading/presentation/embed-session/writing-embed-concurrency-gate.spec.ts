import {
  WRITING_EMBED_GATE_DEFAULTS,
  WritingEmbedConcurrencyGate,
  WritingEmbedGateAbortedError,
} from './writing-embed-concurrency-gate';

describe('WritingEmbedConcurrencyGate', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('uses defaults that sit below the Postgres pool, S3 bulkhead, and iframe timeout', () => {
    expect(WRITING_EMBED_GATE_DEFAULTS).toEqual({
      maxConcurrent: 8,
      maxQueueSize: 392,
      maxWaitMs: 7_000,
    });
  });

  it('admits waiters strictly in FIFO order and prevents newcomers from barging ahead', async () => {
    const gate = new WritingEmbedConcurrencyGate({
      maxConcurrent: 1,
      maxQueueSize: 4,
      maxWaitMs: 5_000,
    });
    const order: string[] = [];
    const signal = new AbortController().signal;

    const first = await gate.acquire(signal);
    const second = gate.acquire(signal).then((permit) => {
      order.push('second');
      return permit;
    });
    const third = gate.acquire(signal).then((permit) => {
      order.push('third');
      return permit;
    });

    expect(gate.active).toBe(1);
    expect(gate.queued).toBe(2);
    expect(gate.tryAcquire()).toBeUndefined();

    first.release();
    // Releasing twice must be a no-op and must not admit third early.
    first.release();
    const secondPermit = await second;
    expect(gate.active).toBe(1);
    expect(gate.queued).toBe(1);

    secondPermit.release();
    const thirdPermit = await third;
    expect(order).toEqual(['second', 'third']);
    expect(gate.active).toBe(1);
    expect(gate.queued).toBe(0);

    thirdPermit.release();
    expect(gate.active).toBe(0);
  });

  it('refuses with retryable SERVICE_OVERLOADED when the queue is full', async () => {
    const gate = new WritingEmbedConcurrencyGate({
      maxConcurrent: 1,
      maxQueueSize: 1,
      maxWaitMs: 5_000,
    });
    const signal = new AbortController().signal;
    const held = await gate.acquire(signal);
    const queued = gate.acquire(signal);

    await expect(gate.acquire(signal)).rejects.toMatchObject({
      code: 'SERVICE_OVERLOADED',
      retryable: true,
      localRefusal: true,
    });
    held.release();
    const queuedPermit = await queued;
    queuedPermit.release();
    expect(gate.active).toBe(0);
    expect(gate.queued).toBe(0);
  });

  it('expires waiters after maxWaitMs with retryable SERVICE_OVERLOADED without leaking a slot', async () => {
    jest.useFakeTimers();
    const gate = new WritingEmbedConcurrencyGate({
      maxConcurrent: 1,
      maxQueueSize: 2,
      maxWaitMs: 1_000,
    });
    const signal = new AbortController().signal;
    const held = await gate.acquire(signal);
    const waiting = gate.acquire(signal);
    const rejection = waiting.catch((error: unknown) => error);

    await jest.advanceTimersByTimeAsync(1_000);
    const expired = await rejection;
    expect(expired).toMatchObject({
      code: 'SERVICE_OVERLOADED',
      retryable: true,
    });
    expect(gate.queued).toBe(0);
    expect(gate.active).toBe(1);

    held.release();
    expect(gate.active).toBe(0);
  });

  it('removes an aborted waiter immediately and rejects pre-aborted callers', async () => {
    const gate = new WritingEmbedConcurrencyGate({
      maxConcurrent: 1,
      maxQueueSize: 2,
      maxWaitMs: 5_000,
    });
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(gate.acquire(preAborted.signal)).rejects.toBeInstanceOf(
      WritingEmbedGateAbortedError,
    );
    expect(gate.active).toBe(0);

    const held = await gate.acquire(new AbortController().signal);
    const aborting = new AbortController();
    const w1 = gate.acquire(aborting.signal);
    const w2 = gate.acquire(new AbortController().signal);
    expect(gate.queued).toBe(2);

    aborting.abort();
    await expect(w1).rejects.toBeInstanceOf(WritingEmbedGateAbortedError);
    expect(gate.queued).toBe(1);

    held.release();
    const permit2 = await w2;
    expect(gate.active).toBe(1);
    expect(gate.queued).toBe(0);

    permit2.release();
    expect(gate.active).toBe(0);
  });

  it('refuses new arrivals and drains queued waiters during shutdown', async () => {
    let draining = false;
    const gate = new WritingEmbedConcurrencyGate({
      maxConcurrent: 1,
      maxQueueSize: 2,
      maxWaitMs: 5_000,
      isShuttingDown: () => draining,
    });
    const signal = new AbortController().signal;
    const held = await gate.acquire(signal);
    const queued = gate.acquire(signal);

    draining = true;
    expect(gate.tryAcquire()).toBeUndefined();
    await expect(gate.acquire(signal)).rejects.toMatchObject({
      code: 'SERVICE_OVERLOADED',
      retryable: true,
    });

    gate.rejectQueued();
    await expect(queued).rejects.toMatchObject({
      code: 'SERVICE_OVERLOADED',
      retryable: true,
    });
    expect(gate.queued).toBe(0);
    expect(gate.active).toBe(1);

    held.release();
    expect(gate.active).toBe(0);
  });
});
