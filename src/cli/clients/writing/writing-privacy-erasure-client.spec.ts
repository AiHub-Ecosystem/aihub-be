import { createRequestContext } from '@/common/request-context/request-context.factory';
import { providerOrganizationId } from '@/downstream/writing/v3/writing-v3-organization-id';
import { PRODUCTION_ADAPTER_LIST } from '@/modules/gateway/dispatch/infrastructure/gateway-operation-dispatcher.provider';
import {
  fixtureRecord,
  microInput,
} from '../../../../test/support/writing/writing-micro-exercises.adapters.spec-support';
import { eraseWritingSubject } from './writing-privacy-erasure-client';

const TARGET = { url: 'https://writing.test/', token: 'secret-token' };
const SUBJECT = { organizationId: 'org_acme', endUserId: 'learner-1' };

function fetcher(...responses: (Response | Error)[]) {
  let index = 0;
  return jest.fn(async (_url: string, _init: RequestInit) => {
    const response = responses[index++];
    if (response === undefined) throw new Error('unexpected fetch call');
    if (response instanceof Error) throw response;
    return response;
  });
}

function success(): Response {
  return new Response(null, { status: 204 });
}

const context = {
  ...createRequestContext({
    requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
    receivedAt: new Date('2026-11-01T00:00:00.000Z'),
    deadlineMs: 60_000,
    organizationId: SUBJECT.organizationId,
    apiKeyId: 'ak-dev',
    userId: SUBJECT.endUserId,
    identityMode: 'signed_assertion',
    scopes: ['writing.grade'],
  }),
  environment: 'production' as const,
  idempotencyKey: 'request-key',
};

const TASK1 = {
  question: 'Describe this chart',
  chart_type: 'Bar Chart',
  essay: 'A short essay.',
  image_url: 'https://example.com/chart.png',
};
const TASK2 = {
  question: 'Discuss this topic',
  topic: 'education',
  essay: 'A short essay.',
};
const EXERCISE_GRADE = {
  exercise_type: 'short_writing',
  instruction: 'Write a short answer.',
  question_no: 1,
  question_text: 'Describe a change.',
  question_image: null,
  hint: [],
  sample_answer: 'A sample answer.',
  ai_grading_rubric: 'Assess clarity.',
  note: null,
  user_answer: 'My answer.',
};

/** One input for each production operation that reaches AI Writing. */
const WRITING_INPUTS: Readonly<Record<string, unknown>> = {
  'writing.task1.grade': TASK1,
  'writing.task2.grade': TASK2,
  'writing.v2.task1.grade': TASK1,
  'writing.v2.task2.grade': TASK2,
  'writing.v2.micro-exercises.create': microInput(
    'micro-short_writing.request.json',
  ),
  'writing.v2.standalone-micro-exercises.create': microInput(
    'micro-short_writing.request.json',
  ),
  'writing.v2.practice-sessions.micro-exercises.create': {
    session_id: '11111111-1111-4111-8111-111111111111',
    exercise_index: 1,
    topic: 'Environment',
    writing_task: 2,
    criterion: 'coherence_cohesion',
    error_code: 'CC03',
  },
  'writing.v2.long-writing-exercises.create': fixtureRecord(
    'longwriting.request.json',
  ),
  'writing.v2.micro-exercises.grade': EXERCISE_GRADE,
  'writing.practiceExercises.grades.create': { grade_request: EXERCISE_GRADE },
  'writing.v2.progress-insights.get': { limit: 20 },
};

function writingAdapterOrganizationIds(): string[] {
  return PRODUCTION_ADAPTER_LIST.filter(
    ({ downstream }) => downstream === 'ai-writing',
  ).map((adapter) => {
    const input = WRITING_INPUTS[adapter.operation];
    if (input === undefined) {
      throw new Error(`Add a drift-guard input for ${adapter.operation}`);
    }
    const value = adapter.buildRequest(input as never, context).headers?.[
      'x-aihub-organization-id'
    ];
    if (value === undefined) {
      throw new Error(`${adapter.operation} sends no Organization header`);
    }
    return value;
  });
}

describe('eraseWritingSubject', () => {
  it('sends the recorded DELETE with bound identity headers and completes on 2xx', async () => {
    const fetchImpl = fetcher(success(), success());

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({ kind: 'completed', status: 204 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.map(([, init]) => init)).toEqual([
      expect.objectContaining({
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer secret-token',
          'X-AIHUB-Organization-Id': 'org_acme',
          'X-AIHUB-User-Id': 'learner-1',
        },
        signal: expect.anything() as AbortSignal,
      }),
      expect.objectContaining({
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer secret-token',
          'X-AIHUB-Organization-Id': providerOrganizationId('org_acme'),
          'X-AIHUB-User-Id': 'learner-1',
        },
        signal: expect.anything() as AbortSignal,
      }),
    ]);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'https://writing.test/v1/privacy/user-data',
      'https://writing.test/v1/privacy/user-data',
    ]);
  });

  it('returns the second call retry when the first identifier succeeds', async () => {
    const fetchImpl = fetcher(
      success(),
      new Response(null, { status: 503, headers: { 'Retry-After': '15' } }),
    );

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({ kind: 'retry', status: 503, retryAfterMs: 15_000 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    [401, { kind: 'action_required', errorCode: 'unauthorized' }],
    [503, { kind: 'action_required', errorCode: 'provider_disabled' }],
  ] as const)(
    'returns the second call %i mapping',
    async (status, expected) => {
      const fetchImpl = fetcher(success(), new Response(null, { status }));
      await expect(
        eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
      ).resolves.toEqual(expected);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    },
  );

  it('does not send the derived identifier after the first call fails', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 401 }), success());
    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({ kind: 'action_required', errorCode: 'unauthorized' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('covers every Organization value sent by Writing adapters', async () => {
    const fetchImpl = fetcher(success(), success());
    await eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch);
    const erased = fetchImpl.mock.calls.map(([, init]) =>
      new Headers(init.headers).get('X-AIHUB-Organization-Id'),
    );

    expect(new Set(erased)).toEqual(new Set(writingAdapterOrganizationIds()));
  });

  it('retries a 503 that carries Retry-After without reading the body', async () => {
    const fetchImpl = fetcher(
      new Response('not json', {
        status: 503,
        headers: { 'Retry-After': '15' },
      }),
    );

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({ kind: 'retry', status: 503, retryAfterMs: 15_000 });
  });

  it('requires action on a 503 without Retry-After', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 503 }));

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({
      kind: 'action_required',
      errorCode: 'provider_disabled',
    });
  });

  it('retries a 503 whose Retry-After cannot be parsed, with the default', async () => {
    const fetchImpl = fetcher(
      new Response(null, {
        status: 503,
        headers: { 'Retry-After': 'soon' },
      }),
    );

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({ kind: 'retry', status: 503, retryAfterMs: 60_000 });
  });

  it('requires action on 401', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 401 }));

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({ kind: 'action_required', errorCode: 'unauthorized' });
  });

  it('reports a missing token without calling the provider', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 204 }));

    await expect(
      eraseWritingSubject(
        { url: TARGET.url, token: undefined },
        SUBJECT,
        fetchImpl as typeof fetch,
      ),
    ).resolves.toEqual({
      kind: 'action_required',
      errorCode: 'not_configured',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports a missing URL as not configured without calling the provider', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 204 }));

    await expect(
      eraseWritingSubject(
        { url: '', token: 'secret-token' },
        SUBJECT,
        fetchImpl as typeof fetch,
      ),
    ).resolves.toEqual({
      kind: 'action_required',
      errorCode: 'not_configured',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports another status as unexpected', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 500 }));

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({
      kind: 'action_required',
      errorCode: 'unexpected_status',
    });
  });

  it('retries one minute after a network failure or timeout', async () => {
    const fetchImpl = fetcher(new Error('connection refused'));

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({ kind: 'retry', status: 0, retryAfterMs: 60_000 });
  });
});
