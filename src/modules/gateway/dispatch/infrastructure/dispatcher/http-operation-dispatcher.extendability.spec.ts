import { MockAgent } from 'undici/index.js';

import type { OperationContractMap } from '@/catalog/operations/operation-contract';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { DownstreamAdapterFor } from '@/downstream/downstream-adapter';
import type { DownstreamRequest } from '@/downstream/downstream.types';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import { createHttpOperationDispatcher } from '../../../../../../test/support/gateway/http-operation-dispatcher.testing';

/**
 * Test-only contract extension (#2260): the synthetic echo operation joins
 * the production map as a typed entry, so the full dispatcher stack routes
 * it through the same correlated seam as a real operation — no cast carries
 * it into `OperationId`.
 */
type EchoContracts = OperationContractMap & {
  readonly 'writing.echo.grade': {
    readonly input: {
      readonly question: string;
      readonly chart_type: string;
      readonly essay: string;
      readonly image_url: string;
    };
    readonly output: { readonly echoed: boolean };
  };
};

describe('HttpOperationDispatcher fifth-operation extensibility', () => {
  it('routes a fifth operation when only its adapter is registered', async () => {
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    const pool = mockAgent.get('https://ai-writing.test');
    let interceptedPath: string | undefined;
    pool.intercept({ path: '/echo', method: 'POST' }).reply(200, { ok: true });
    const httpClient = new DownstreamHttpClient(
      'https://ai-writing.test',
      mockAgent,
    );
    const fifthAdapter: DownstreamAdapterFor<
      'writing.echo.grade',
      EchoContracts
    > = {
      operation: 'writing.echo.grade',
      downstream: 'ai-writing',
      buildRequest: (input, _context): DownstreamRequest => {
        interceptedPath = '/echo';
        return { method: 'POST', path: '/echo', body: input };
      },
      parseResponse: () => ({ echoed: true }),
    };
    const dispatcher = createHttpOperationDispatcher<EchoContracts>(
      httpClient,
      { mint: async () => 'token-abc' },
      [fifthAdapter],
      noOpDispatchAttemptRecord,
    );

    const result = await dispatcher.dispatch(
      'writing.echo.grade',
      {
        question: 'Describe the chart.',
        chart_type: 'Bar Chart',
        essay: 'A clear essay.',
        image_url: 'https://example.com/chart.png',
      },
      createRequestContext({
        requestId: 'req-fifth',
        receivedAt: new Date(),
        deadlineMs: 5_000,
        organizationId: 'org_test',
        scopes: [],
      }),
    );

    expect(interceptedPath).toBe('/echo');
    expect(result.operation).toBe('writing.echo.grade');
    expect(result.data).toEqual({ echoed: true });
    await mockAgent.close();
  });
});
