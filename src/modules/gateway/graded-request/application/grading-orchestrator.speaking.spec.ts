import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import {
  fixture,
  metadata,
  receivedAt,
  speakingData,
} from '../../../../../test/support/gateway/grading-orchestrator.spec-support';
import { type CatalogLookup } from './grading-orchestrator';

describe('GradingOrchestratorPort', () => {
  it('dispatches both Speaking operations directly with the lifecycle signal and individual deadlines', async () => {
    const { port, calls, executions } = fixture();
    const lifecycle = new AbortController();
    const common = metadata(lifecycle.signal);
    const multipartInput = {
      audio: {
        blob: new Blob(['audio']),
        filename: 'answer.wav',
        contentType: 'audio/wav',
      },
      part: 1 as const,
      questionId: 'p1_hometown',
    };
    const jsonInput = {
      audioUrl: 'https://example.com/answer.wav',
      part: 1 as const,
      questionId: 'p1_hometown',
      testType: 'Practice',
    };

    const multipart = await port.execute({
      ...common,
      operation: 'speaking.grading',
      input: multipartInput,
    });
    lifecycle.abort();
    const json = await port.execute({
      ...common,
      operation: 'speaking.grading-json',
      input: jsonInput,
    });

    expect(multipart).toMatchObject({
      operation: 'speaking.grading',
      data: speakingData,
    });
    expect(json).toMatchObject({
      operation: 'speaking.grading-json',
      data: speakingData,
    });
    expect(executions).toHaveLength(0);
    expect(calls).toHaveLength(2);
    const multipartCall = calls.find(
      (call) => call.operation === 'speaking.grading',
    );
    const jsonCall = calls.find(
      (call) => call.operation === 'speaking.grading-json',
    );
    expect(multipartCall?.input).toBe(multipartInput);
    expect(jsonCall?.input).toBe(jsonInput);
    expect(multipartCall?.abortedAtDispatch).toBe(false);
    expect(jsonCall?.abortedAtDispatch).toBe(true);
    for (const call of calls) {
      expect(call.context).toMatchObject({
        organizationId: 'org-183',
        userId: 'user-183',
        identityMode: 'declared_id',
        receivedAt,
        deadlineAt: new Date(
          receivedAt.getTime() + OPERATION_CATALOG[call.operation].timeoutMs,
        ),
        signal: lifecycle.signal,
      });
      expect(call.context.signal).toBe(lifecycle.signal);
    }
  });

  it('ignores preloaded replay data for an operation cataloged without idempotency', async () => {
    const { port, calls, executions } = fixture();

    const result = await port.execute({
      ...metadata(new AbortController().signal),
      operation: 'speaking.grading-json',
      input: {
        audioUrl: 'https://example.com/answer.wav',
        part: 1,
        questionId: 'p1_hometown',
      },
      completedReplay: {
        responseStatus: 200,
        responseBody: { malformed: true },
      },
    });

    expect(result).toMatchObject({
      operation: 'speaking.grading-json',
      data: speakingData,
    });
    expect(result.idempotentReplay).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(executions).toHaveLength(0);
  });

  it('decodes a Speaking replay when idempotency is enabled by its catalog entry', async () => {
    const catalog: CatalogLookup = {
      ...OPERATION_CATALOG,
      'speaking.grading-json': {
        ...OPERATION_CATALOG['speaking.grading-json'],
        idempotency: 'required',
      },
    };
    const { port, calls, executions } = fixture(catalog);
    const command = {
      ...metadata(new AbortController().signal),
      operation: 'speaking.grading-json' as const,
      input: {
        audioUrl: 'https://example.com/answer.wav',
        part: 1 as const,
        questionId: 'p1_hometown',
      },
      idempotencyKey: 'speaking-grade-key',
    };

    const first = await port.execute(command);
    const replay = await port.execute(command);

    expect(first.data).toEqual(speakingData);
    expect(replay).toMatchObject({
      operation: 'speaking.grading-json',
      data: speakingData,
      downstreamMs: 0,
      idempotentReplay: true,
    });
    expect(calls).toHaveLength(1);
    expect(executions).toHaveLength(2);
  });
});
