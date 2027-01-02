import { Blob } from 'node:buffer';

import { createRequestContext } from '@/common/request-context/request-context.factory';
import { speakingSandboxOrganizationId } from '@/downstream/speaking/speaking-identity-headers';
import { PRODUCTION_ADAPTER_LIST } from '@/modules/gateway/dispatch/infrastructure/gateway-operation-dispatcher.provider';
import { eraseSpeakingSubject } from './speaking-privacy-erasure-client';

const TARGET = { url: 'https://speaking.test/', token: 'speaking-secret' };
const SUBJECT = { organizationId: 'org_acme', endUserId: 'learner-1' };
const SANDBOX_ORG = speakingSandboxOrganizationId(SUBJECT.organizationId);

function speakingContext(environment: 'production' | 'sandbox') {
  return {
    ...createRequestContext({
      requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
      receivedAt: new Date('2027-01-02T00:00:00.000Z'),
      deadlineMs: 60_000,
      organizationId: SUBJECT.organizationId,
      apiKeyId: 'ak-dev',
      userId: SUBJECT.endUserId,
      identityMode: 'signed_assertion',
      scopes: ['speaking.grade'],
    }),
    environment,
    idempotencyKey: 'request-key',
  };
}

const AUDIO = {
  blob: new Blob(['synthetic']),
  filename: 'answer.wav',
  contentType: 'audio/wav',
};
const SPEAKING_INPUTS: Readonly<Record<string, unknown>> = {
  'speaking.grading': { audio: AUDIO, part: 1, questionId: 'q1' },
  'speaking.grading-json': {
    audioUrl: 'https://audio.test/a.wav',
    part: 1,
    questionId: 'q1',
  },
  'speaking.v2.question-grading': { audio: AUDIO, part: 1, questionId: 'q1' },
  'speaking.v2.part-grading': { part_result_id: 'part-1' },
  'speaking.v2.test-grading': { test_id: 'test-1', part_result_ids: ['p1'] },
  'speaking.v2.response-get': { response_id: 'resp-1' },
  'speaking.v2.part-get': { part_result_id: 'part-1' },
  'speaking.v2.test-get': { test_id: 'test-1' },
};

function speakingAdapterOrgValues(): string[] {
  return PRODUCTION_ADAPTER_LIST.filter(
    ({ downstream }) => downstream === 'ai-speaking',
  ).flatMap((adapter) => {
    const input = SPEAKING_INPUTS[adapter.operation];
    if (input === undefined) {
      throw new Error(`Add a drift-guard input for ${adapter.operation}`);
    }
    return (['production', 'sandbox'] as const).map((environment) => {
      const value = adapter.buildRequest(
        input as never,
        speakingContext(environment),
      ).headers?.['x-aihub-organization-id'];
      if (value === undefined) {
        throw new Error(`${adapter.operation} sends no Organization header`);
      }
      return value;
    });
  });
}

function mockFetch(...steps: (Response | Error)[]) {
  let cursor = 0;
  return jest.fn(async (_url: string, _init: RequestInit) => {
    const next = steps[cursor++];
    if (next === undefined) throw new Error('unexpected fetch call');
    // DOMException is not instanceof Error in Jest's VM realm, so match Response instead.
    if (next instanceof Response) return next;
    throw next;
  });
}

function assertNoSensitiveValues(outcome: unknown): void {
  const serialized = JSON.stringify(outcome);
  for (const sensitive of [
    TARGET.token,
    SUBJECT.organizationId,
    SANDBOX_ORG,
    SUBJECT.endUserId,
    'private-body',
  ]) {
    expect(serialized).not.toContain(sensitive);
  }
}

describe('eraseSpeakingSubject', () => {
  it('erases original then Sandbox Organization ID and allows safe repeats', async () => {
    const fetchImpl = mockFetch(
      new Response(null, { status: 204 }),
      new Response(null, { status: 204 }),
      new Response(null, { status: 204 }),
      new Response(null, { status: 204 }),
    );

    const first = await eraseSpeakingSubject(
      TARGET,
      SUBJECT,
      fetchImpl as typeof fetch,
    );
    const second = await eraseSpeakingSubject(
      TARGET,
      SUBJECT,
      fetchImpl as typeof fetch,
    );

    expect(first).toEqual({ kind: 'completed', status: 204 });
    expect(second).toEqual({ kind: 'completed', status: 204 });
    assertNoSensitiveValues(first);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'https://speaking.test/v1/privacy/user-data',
      'https://speaking.test/v1/privacy/user-data',
      'https://speaking.test/v1/privacy/user-data',
      'https://speaking.test/v1/privacy/user-data',
    ]);
    const sentOrgIds = fetchImpl.mock.calls.map(([, init]) => {
      const headers = new Headers(init.headers);
      expect(headers.get('Authorization')).toBe('Bearer speaking-secret');
      expect(headers.get('X-AIHUB-User-Id')).toBe('learner-1');
      expect(init.method).toBe('DELETE');
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return headers.get('X-AIHUB-Organization-Id');
    });
    expect(sentOrgIds).toEqual([
      'org_acme',
      SANDBOX_ORG,
      'org_acme',
      SANDBOX_ORG,
    ]);
  });

  it('covers every Organization value sent by Speaking adapters', async () => {
    const fetchImpl = mockFetch(
      new Response(null, { status: 204 }),
      new Response(null, { status: 204 }),
    );
    await eraseSpeakingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch);
    const erased = fetchImpl.mock.calls.map(([, init]) =>
      new Headers(init.headers).get('X-AIHUB-Organization-Id'),
    );

    expect(new Set(erased)).toEqual(new Set(speakingAdapterOrgValues()));
  });

  it('repeats both calls on the next run when the second call fails', async () => {
    const fetchImpl = mockFetch(
      new Response(null, { status: 204 }),
      new Response('private-body', {
        status: 503,
        headers: { 'Retry-After': '5' },
      }),
      new Response(null, { status: 204 }),
      new Response(null, { status: 204 }),
    );

    const failed = await eraseSpeakingSubject(
      TARGET,
      SUBJECT,
      fetchImpl as typeof fetch,
    );
    expect(failed).toEqual({ kind: 'retry', status: 503, retryAfterMs: 5_000 });
    assertNoSensitiveValues(failed);

    const retried = await eraseSpeakingSubject(
      TARGET,
      SUBJECT,
      fetchImpl as typeof fetch,
    );
    expect(retried).toEqual({ kind: 'completed', status: 204 });
    expect(
      fetchImpl.mock.calls.map(([, init]) =>
        new Headers(init.headers).get('X-AIHUB-Organization-Id'),
      ),
    ).toEqual(['org_acme', SANDBOX_ORG, 'org_acme', SANDBOX_ORG]);
  });

  it('stops after the first call fails', async () => {
    const fetchImpl = mockFetch(
      new Response('private-body', { status: 401 }),
      new Response(null, { status: 204 }),
    );

    const outcome = await eraseSpeakingSubject(
      TARGET,
      SUBJECT,
      fetchImpl as typeof fetch,
    );
    expect(outcome).toEqual({
      kind: 'action_required',
      errorCode: 'unauthorized',
    });
    assertNoSensitiveValues(outcome);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      '503 without Retry-After',
      new Response('private-body', { status: 503 }),
      { kind: 'action_required', errorCode: 'provider_disabled' },
    ],
    [
      '401 unauthorized',
      new Response('private-body', { status: 401 }),
      { kind: 'action_required', errorCode: 'unauthorized' },
    ],
    [
      '400 malformed identity header',
      new Response('private-body', { status: 400 }),
      { kind: 'action_required', errorCode: 'unexpected_status' },
    ],
    [
      '422 unexpected validation status',
      new Response('private-body', { status: 422 }),
      { kind: 'action_required', errorCode: 'unexpected_status' },
    ],
    [
      '500 unexpected server status',
      new Response('private-body', { status: 500 }),
      { kind: 'action_required', errorCode: 'unexpected_status' },
    ],
    [
      '503 with unparseable Retry-After',
      new Response('private-body', {
        status: 503,
        headers: { 'Retry-After': 'later' },
      }),
      { kind: 'retry', status: 503, retryAfterMs: 60_000 },
    ],
    [
      'network error',
      new Error('private-body connection refused'),
      { kind: 'retry', status: 0, retryAfterMs: 60_000 },
    ],
    [
      'timeout error',
      new DOMException('private-body timed out', 'TimeoutError'),
      { kind: 'retry', status: 0, retryAfterMs: 60_000 },
    ],
  ] as const)(
    'maps %s without leaking details',
    async (_label, reply, want) => {
      const fetchImpl = mockFetch(reply);
      const outcome = await eraseSpeakingSubject(
        TARGET,
        SUBJECT,
        fetchImpl as typeof fetch,
      );
      expect(outcome).toEqual(want);
      assertNoSensitiveValues(outcome);
    },
  );

  it.each([
    { url: '', token: 'speaking-secret' },
    { url: '   ', token: 'speaking-secret' },
    { url: TARGET.url, token: undefined },
    { url: TARGET.url, token: '   ' },
  ])('returns not_configured without calling fetch for %o', async (target) => {
    const fetchImpl = mockFetch(new Response(null, { status: 204 }));
    const outcome = await eraseSpeakingSubject(
      target,
      SUBJECT,
      fetchImpl as typeof fetch,
    );
    expect(outcome).toEqual({
      kind: 'action_required',
      errorCode: 'not_configured',
    });
    assertNoSensitiveValues(outcome);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
