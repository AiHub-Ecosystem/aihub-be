import type { AddressInfo } from 'node:net';

import { AppError } from '@/common/errors/app-error';
import {
  GRADE_URL,
  VALID_BODY,
  app,
  dispatcher,
  knobs,
  metricValue,
  registerCompletionLogHarness,
  undeliveredRepository,
  usageRepository,
} from '../../../../../test/support/metering/request-completion-log.spec-support';

async function waitFor(
  condition: () => boolean,
  label = 'metering outcome',
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for ${label}: usage=${usageRepository.records.length} undelivered=${undeliveredRepository.records.length}`,
      );
    }
    // real-timer-ok: polling a real socket disconnect's durable writes
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

function gradeUrl(): string {
  const address = app
    .getHttpAdapter()
    .getInstance()
    .server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}${GRADE_URL}`;
}

function gradeFetch(signal?: AbortSignal): Promise<Response> {
  return fetch(gradeUrl(), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': 'undelivered-response-test',
    },
    body: JSON.stringify(VALID_BODY),
    ...(signal === undefined ? {} : { signal }),
  });
}

async function undeliveredMetric(): Promise<number> {
  return metricValue(app, 'aihub_billed_undelivered_total', {
    operation: 'writing.task1.grade',
  });
}

describe('undelivered responses over the HTTP boundary (ADR-0258, #406)', () => {
  registerCompletionLogHarness();

  it('writes no undelivered row for a completed response', async () => {
    const before = await undeliveredMetric();

    const response = await gradeFetch();
    expect(response.status).toBe(200);
    await response.text();

    await waitFor(() => usageRepository.records.length === 1);
    // real-timer-ok: give the socket-close path its chance to (not) fire
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    expect(usageRepository.records[0]?.billableRequests).toBe(1);
    expect(undeliveredRepository.records).toEqual([]);
    expect(await undeliveredMetric()).toBe(before);
  });

  it('records one undelivered row beside the billed Writing record when the client leaves mid-grading', async () => {
    const before = await undeliveredMetric();
    const gate = dispatcher.stall();
    const caller = new AbortController();
    const responsePromise = gradeFetch(caller.signal).then(
      (response) => ({ response }),
      (error: unknown) => ({ error }),
    );

    await gate.started;
    caller.abort();
    // Release only once the server's lifecycle signal shows it observed the
    // disconnect; releasing instantly would race the abort hooks.
    await waitFor(
      () => dispatcher.dispatchSignal?.aborted === true,
      'server to observe the disconnect',
    );
    gate.release();

    const settled = await responsePromise;
    expect(settled).toMatchObject({ error: { name: 'AbortError' } });
    await waitFor(
      () =>
        usageRepository.records.length === 1 &&
        undeliveredRepository.records.length === 1,
      'billed usage plus undelivered row',
    );

    const [usage] = usageRepository.records;
    expect(usage?.billableRequests).toBe(1);
    expect(undeliveredRepository.records).toEqual([
      {
        requestId: usage?.requestId,
        organizationId: usage?.organizationId,
        operation: 'writing.task1.grade',
      },
    ]);
    expect(await undeliveredMetric()).toBe(before + 1);

    // The stored result still replays for free under the same key.
    knobs.idempotencyReplay = true;
    const replay = await gradeFetch();
    expect(replay.status).toBe(200);
    await replay.text();
    await waitFor(() => usageRepository.records.length === 2);
    expect(usageRepository.records[1]?.billableRequests).toBe(0);
    expect(undeliveredRepository.records).toHaveLength(1);
  });

  // The synchronous shape #406 names for Speaking: the downstream call runs
  // on the caller signal, so a disconnect aborts it and nothing bills. The
  // harness route is Writing, but its dispatcher here aborts on the same
  // lifecycle signal a Speaking dispatch would receive.
  it('bills nothing and records nothing when the synchronous downstream call aborts with the caller', async () => {
    const before = await undeliveredMetric();
    const { started } = dispatcher.stallUntilSignalAborts(
      new AppError({
        code: 'AI_SERVICE_ERROR',
        message: 'AI Service returned an error',
        retryable: true,
      }),
    );
    const caller = new AbortController();
    const responsePromise = gradeFetch(caller.signal).then(
      (response) => ({ response }),
      (error: unknown) => ({ error }),
    );

    const signal = await started;
    caller.abort();
    await waitFor(() => signal.aborted, 'server lifecycle signal to abort');
    await responsePromise;

    await waitFor(() => usageRepository.records.length === 1);
    expect(usageRepository.records[0]?.billableRequests).toBe(0);
    expect(undeliveredRepository.records).toEqual([]);
    expect(await undeliveredMetric()).toBe(before);
  });
});
