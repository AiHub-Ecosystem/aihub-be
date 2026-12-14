import { getMetrics } from '@/common/observability/metrics/metrics';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { DownstreamRetryBudgetPort } from '@/modules/gateway/dispatch/application/policy/downstream-retry-budget.port';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import {
  adapter,
  createHttp2Harness,
  describeWithNativeHttp2RefusedStream,
  jsonRequest,
  retryBudget,
  serializedBody,
} from '../../../../../../test/support/gateway/downstream-http2-replay.spec-support';
import { createHttpOperationDispatcher } from '../../../../../../test/support/gateway/http-operation-dispatcher.testing';

describe('Undici HTTP/2 protocol replays', () => {
  describeWithNativeHttp2RefusedStream('REFUSED_STREAM replay', () => {
    it('replays one refused JSON stream inside one gateway attempt', async () => {
      const harness = createHttp2Harness(['refused', 'success']);
      await harness.ready;
      const budget: DownstreamRetryBudgetPort = {
        ...retryBudget,
        recordFirstAttempt: async () => true,
        reserveRetry: async () => 'admitted',
      };
      const recordFirstAttempt = jest.spyOn(budget, 'recordFirstAttempt');
      const reserveRetry = jest.spyOn(budget, 'reserveRetry');
      const breakers = new DownstreamCircuitBreakers();
      const breakerExecute = jest.spyOn(breakers, 'execute');
      const dispatcher = createHttpOperationDispatcher(
        harness.client,
        { mint: async () => 'internal-token' },
        [adapter],
        noOpDispatchAttemptRecord,
        undefined,
        budget,
        () => 0,
        breakers,
      );
      const logicalCalls = jest.spyOn(harness.client, 'request');
      try {
        const outcome = await dispatcher
          .dispatch(
            'writing.task1.grade',
            {
              question: 'Describe the chart.',
              chart_type: 'Bar Chart',
              essay: 'A clear essay.',
              image_url: 'https://example.com/chart.png',
            },
            createRequestContext({
              requestId: 'req_http2_replay',
              receivedAt: new Date(),
              deadlineMs: 5_000,
              organizationId: 'org_http2_test',
              scopes: [],
            }),
          )
          .then(
            (value) => value,
            (error: unknown) => ({ error }),
          );
        expect(outcome).toMatchObject({ data: { ok: true } });

        expect(logicalCalls).toHaveBeenCalledTimes(1);
        expect(harness.attempts).toHaveLength(2);
        expect(harness.executions).toEqual([serializedBody]);
        expect(harness.protocols).toEqual(['h2']);
        expect(recordFirstAttempt).toHaveBeenCalledTimes(1);
        expect(reserveRetry).not.toHaveBeenCalled();
        expect(breakerExecute).toHaveBeenCalledTimes(1);
        expect(await getMetrics()).toContain(
          'aihub_breaker_state{operation="writing.task1.grade"} 0',
        );
      } finally {
        breakers.onApplicationShutdown();
        await harness.close();
      }
    });
  });

  it('replays a GOAWAY-excluded stream and serves a stream at or below lastStreamID', async () => {
    const excluded = createHttp2Harness(['goaway-below', 'success']);
    await excluded.ready;
    try {
      await expect(jsonRequest(excluded.client)).resolves.toMatchObject({
        status: 200,
        body: { ok: true },
      });
      expect(excluded.attempts).toHaveLength(2);
      expect(excluded.executions).toEqual([serializedBody]);
      expect(excluded.protocols).toEqual(['h2', 'h2']);
      expect(excluded.goawayCount).toBe(1);
    } finally {
      await excluded.close();
    }

    const accepted = createHttp2Harness(['goaway-above', 'goaway-above']);
    await accepted.ready;
    try {
      const responses = await Promise.all([
        jsonRequest(accepted.client),
        jsonRequest(accepted.client),
      ]);
      expect(responses.map(({ status }) => status)).toEqual([200, 200]);
      expect(accepted.streamIds).toEqual([1, 3]);
      expect(accepted.attempts).toHaveLength(2);
      expect(accepted.executions).toEqual([serializedBody, serializedBody]);
    } finally {
      await accepted.close();
    }
  });
});
