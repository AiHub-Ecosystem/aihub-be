import type { Logger } from '@nestjs/common';
import type { MockAgent } from 'undici/index.js';

import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type {
  GradeResponse,
  GradeTask1Request,
} from '@/contracts/writing/grading';
import type { DownstreamAdapter } from '@/downstream/downstream-adapter';
import type { DownstreamRequest } from '@/downstream/downstream.types';
import type { SandboxDispatchBudgetPort } from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import type { InternalTokenIssuerPort } from '@/modules/gateway/dispatch/application/internal-token-issuer.port';
import type {
  DownstreamRetryBudgetDecision,
  DownstreamRetryBudgetPort,
} from '@/modules/gateway/dispatch/application/policy/downstream-retry-budget.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import type {
  DispatchAttemptOutcome,
  DispatchAttemptRecordPort,
  DispatchAttemptStart,
} from '@/modules/metering/public/dispatch-attempts';
import { createHttpOperationDispatcher } from './http-operation-dispatcher.testing';

export function fakeGradeAdapter(
  path: string,
  error = new AppError({
    code: 'AI_SERVICE_CONTRACT_VIOLATION',
    message: 'invalid response',
    retryable: false,
  }),
): DownstreamAdapter<GradeTask1Request, GradeResponse> {
  return {
    operation: 'writing.task1.grade',
    downstream: 'ai-writing',
    buildRequest: (input): DownstreamRequest => ({
      method: 'POST',
      path,
      body: {
        question: input.question,
        topic: input.chart_type,
        essay: input.essay,
        url: input.image_url,
      },
    }),
    parseResponse: (): GradeResponse => {
      throw error;
    },
  };
}

export const gradeInput: GradeTask1Request = {
  question: 'Describe the chart.',
  chart_type: 'Bar Chart',
  essay: 'A clear essay.',
  image_url: 'https://example.com/chart.png',
};

export const gradeResponse: GradeResponse = {
  overall_band: 7,
  language: 'vi',
  criteria: (
    [
      'task_achievement',
      'task_response',
      'coherence_cohesion',
      'lexical_resource',
    ] satisfies GradeResponse['criteria'][number]['id'][]
  ).map((id) => ({
    id,
    name: id,
    band: 7,
    band_reason: 'clear',
    strengths: [],
    improvements: [],
  })),
  summary: '',
  suggestions: [],
  next_steps: [],
  annotations: [],
};

export class FakeTokenIssuer implements InternalTokenIssuerPort {
  constructor(private readonly token = 'token-abc') {}

  mint(): Promise<string> {
    return Promise.resolve(this.token);
  }
}

export function fakeDispatchAttempts() {
  const starts: DispatchAttemptStart[] = [];
  let nextAttempt = 0;
  const outcomes: Array<{
    readonly attemptId: string;
    readonly outcome: DispatchAttemptOutcome;
  }> = [];
  const recordOutcome = jest.fn(
    async (
      _organizationId: string,
      attemptId: string,
      outcome: DispatchAttemptOutcome,
    ) => {
      outcomes.push({ attemptId, outcome });
    },
  );
  const recorder: DispatchAttemptRecordPort = {
    beginAttempt: jest.fn(async (input) => {
      starts.push(input);
      return `attempt-${++nextAttempt}`;
    }),
    recordOutcome,
  };
  return { recorder, starts, outcomes };
}

export function context(deadlineMs = 5_000, signal?: AbortSignal) {
  return createRequestContext({
    requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
    receivedAt: new Date(),
    deadlineMs,
    organizationId: 'org_test',
    userId: 'student-1',
    identityMode: 'declared_id',
    scopes: [],
    ...(signal === undefined ? {} : { signal }),
  });
}

export function sandboxContext(signal?: AbortSignal) {
  return {
    ...context(5_000, signal),
    organizationId: 'org_sandbox',
    environment: AIHUB_ENVIRONMENT.sandbox,
  };
}

export function fakeSandboxBudget(
  admitted = true,
): SandboxDispatchBudgetPort & {
  reserveCalls: unknown[];
  releaseCalls: readonly string[][];
} {
  const budget = {
    reserveCalls: [] as unknown[],
    releaseCalls: [] as string[][],
    async reserve(input: unknown) {
      this.reserveCalls.push(input);
      return admitted;
    },
    async release(organizationId: string, requestId: string) {
      this.releaseCalls.push([organizationId, requestId]);
    },
    async allowanceFor() {
      return {
        monthlyLimit: 5,
        reserved: 0,
        sharedMonthlyLimit: 500,
        sharedReserved: 0,
      };
    },
  };
  return budget;
}

export function fakeDownstreamRetryBudget(
  decision: DownstreamRetryBudgetDecision = 'admitted',
) {
  const recordFirstAttempt = jest.fn(
    async (
      _operation: Parameters<
        DownstreamRetryBudgetPort['recordFirstAttempt']
      >[0],
      _requestId: string,
    ) => true,
  );
  const reserveRetry = jest.fn(
    async (
      _operation: Parameters<DownstreamRetryBudgetPort['reserveRetry']>[0],
      _requestId: string,
      _retryNumber: number,
    ): Promise<DownstreamRetryBudgetDecision> => decision,
  );
  const port: DownstreamRetryBudgetPort = {
    isEnabled: () => true,
    expectedAttemptMs: () => 100,
    recordFirstAttempt,
    reserveRetry,
  };
  return { port, recordFirstAttempt, reserveRetry };
}

export function readLogLine(
  loggerError: jest.SpiedFunction<Logger['error']>,
): Record<string, unknown> {
  expect(loggerError).toHaveBeenCalledTimes(1);
  const call = loggerError.mock.calls[0];
  expect(call).toHaveLength(1);
  const payload: unknown = call?.[0];
  if (!isRecord(payload)) {
    throw new Error('the dispatcher failure log is not an object');
  }
  return payload;
}

export function expectFailureLogLine(
  payload: Record<string, unknown>,
  expected: Record<string, unknown>,
): void {
  const { downstream_ms, ...fields } = payload;
  expect(fields).toEqual(expected);
  expect(typeof downstream_ms).toBe('number');
}

export function downstreamMs(payload: Record<string, unknown>): number {
  const downstreamMs = payload['downstream_ms'];
  if (typeof downstreamMs !== 'number') {
    throw new Error('downstream_ms is missing from the failure log');
  }

  return downstreamMs;
}

export function rejectWhenAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const rejectTimeout = (): void =>
      reject(
        new AppError({
          code: 'AI_SERVICE_TIMEOUT',
          message: 'AI service request timed out',
          retryable: true,
        }),
      );
    signal.addEventListener('abort', rejectTimeout, { once: true });
    if (signal.aborted) rejectTimeout();
  });
}

export async function metricCount(name: string): Promise<number> {
  const prefix = `${name}{operation="writing.task1.grade"} `;
  const line = (await getMetrics())
    .split('\n')
    .find((candidate) => candidate.startsWith(prefix));
  return Number(line?.slice(prefix.length) ?? 0);
}

export function createDispatchFixture(
  mockAgent: MockAgent,
  {
    dispatchAttempts,
    sandboxBudget,
    retryBudget,
  }: {
    dispatchAttempts: DispatchAttemptRecordPort;
    sandboxBudget?: SandboxDispatchBudgetPort;
    retryBudget?: DownstreamRetryBudgetPort;
  },
) {
  const httpClient = new DownstreamHttpClient(
    'https://ai-writing.test',
    mockAgent,
  );
  const request = jest.spyOn(httpClient, 'request');
  const dispatcher = createHttpOperationDispatcher(
    httpClient,
    new FakeTokenIssuer(),
    [fakeGradeAdapter('/task-one')],
    dispatchAttempts,
    sandboxBudget,
    retryBudget,
  );
  return { dispatcher, request };
}
