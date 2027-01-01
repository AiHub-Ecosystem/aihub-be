import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { isRecord } from '@/common/is-record';
import {
  fixture,
  metadata,
  receivedAt,
  writingData,
} from '../../../../../test/support/gateway/grading-orchestrator.spec-support';

describe('GradingOrchestratorPort', () => {
  it('validates a retained micro response after the application hook adds its exercise id', async () => {
    const { port } = fixture();

    await expect(
      port.execute({
        ...metadata(new AbortController().signal),
        operation: 'writing.v2.standalone-micro-exercises.create',
        input: {
          topic: 'education',
          writing_task: 2,
          criterion: 'grammatical_range_accuracy',
          error_code: 'GRA01',
          prompt: 'Use the target form.',
          question_type: 'grammar',
          comments: [{ quote: 'She go.', explanation: 'Use agreement.' }],
          exercise_type: 'choose_from_list',
        },
        idempotencyKey: 'retained-micro-1',
        beforeResultStored: async (result) => {
          if (!isRecord(result.data) || !isRecord(result.data['meta'])) {
            throw new Error('Expected a retained micro response');
          }
          result.data['meta']['exercise_id'] = 'not-a-uuid';
        },
      }),
    ).rejects.toThrow('Writing response is malformed');
  });

  it('returns a quota-approved completed replay without rechecking idempotency or dispatching', async () => {
    const { port, calls, executions } = fixture();
    const result = await port.execute({
      ...metadata(new AbortController().signal),
      operation: 'writing.task1.grade',
      input: {
        question: 'Describe the chart.',
        chart_type: 'Bar Chart',
        essay: 'A clear essay.',
        image_url: 'https://example.com/chart.png',
      },
      idempotencyKey: 'grade-1',
      completedReplay: {
        responseStatus: 200,
        responseBody: {
          operation: 'writing.task1.grade',
          data: writingData,
          downstreamMs: 23,
        },
      },
    });

    expect(result).toMatchObject({
      data: writingData,
      downstreamMs: 0,
      idempotentReplay: true,
    });
    expect(calls).toEqual([]);
    expect(executions).toEqual([]);
  });

  it('uses the ingress deadline and detached Writing work context for both tasks and their replays', async () => {
    const { port, calls, executions, workSignal, workDeadline } = fixture();
    const lifecycle = new AbortController();
    lifecycle.abort();
    const backgroundLifecycle = {
      started: jest.fn(),
      settled: jest.fn(),
    };
    const common = { ...metadata(lifecycle.signal), backgroundLifecycle };
    const task1DispatchStart = jest.fn();
    const task2DispatchStart = jest.fn();
    const task1 = {
      ...common,
      onDispatchStart: task1DispatchStart,
      operation: 'writing.task1.grade' as const,
      input: {
        question: 'Describe the chart.',
        chart_type: 'Bar Chart' as const,
        essay: 'A clear essay.',
        image_url: 'https://example.com/chart.png',
      },
      idempotencyKey: 'task1-key',
    };
    const task2 = {
      ...common,
      onDispatchStart: task2DispatchStart,
      operation: 'writing.task2.grade' as const,
      input: {
        question: 'Discuss the topic.',
        topic: 'education',
        essay: 'A clear essay.',
      },
      idempotencyKey: 'task2-key',
    };

    const firstTask1 = await port.execute(task1);
    const firstTask2 = await port.execute(task2);
    const replayTask1 = await port.execute(task1);
    const replayTask2 = await port.execute(task2);

    expect(firstTask1).toMatchObject({
      operation: 'writing.task1.grade',
      data: writingData,
    });
    expect(firstTask2).toMatchObject({
      operation: 'writing.task2.grade',
      data: writingData,
    });
    expect(calls).toHaveLength(2);
    const task1Call = calls.find(
      (call) => call.operation === 'writing.task1.grade',
    );
    const task2Call = calls.find(
      (call) => call.operation === 'writing.task2.grade',
    );
    expect(task1Call?.input).toBe(task1.input);
    expect(task2Call?.input).toBe(task2.input);
    expect(task1Call?.context).toMatchObject({
      organizationId: 'org-183',
      apiKeyId: 'key-183',
      userId: 'user-183',
      receivedAt,
      deadlineAt: workDeadline,
      signal: workSignal,
    });
    expect(task2Call?.context).toMatchObject({
      organizationId: 'org-183',
      apiKeyId: 'key-183',
      userId: 'user-183',
      receivedAt,
      deadlineAt: workDeadline,
      signal: workSignal,
    });
    expect(executions).toHaveLength(4);
    expect(
      executions.find(
        (execution) => execution.operation === 'writing.task1.grade',
      ),
    ).toMatchObject({
      requestId: 'req-183',
      requestBody: task1.input,
      organizationId: 'org-183',
      actorId: 'user-183',
      idempotencyKey: 'task1-key',
      signal: lifecycle.signal,
      deadlineAt: new Date(
        receivedAt.getTime() +
          OPERATION_CATALOG['writing.task1.grade'].timeoutMs,
      ),
      backgroundLifecycle,
    });
    expect(
      executions.find(
        (execution) => execution.operation === 'writing.task2.grade',
      ),
    ).toMatchObject({
      requestBody: task2.input,
      idempotencyKey: 'task2-key',
      signal: lifecycle.signal,
      deadlineAt: new Date(
        receivedAt.getTime() +
          OPERATION_CATALOG['writing.task2.grade'].timeoutMs,
      ),
      backgroundLifecycle,
    });
    expect(task1Call?.abortedAtDispatch).toBe(false);
    expect(task2Call?.abortedAtDispatch).toBe(false);
    expect(task1DispatchStart).toHaveBeenCalledTimes(1);
    expect(task2DispatchStart).toHaveBeenCalledTimes(1);
    expect(replayTask1).toMatchObject({
      operation: 'writing.task1.grade',
      data: writingData,
      downstreamMs: 0,
      idempotentReplay: true,
    });
    expect(replayTask2).toMatchObject({
      operation: 'writing.task2.grade',
      data: writingData,
      downstreamMs: 0,
      idempotentReplay: true,
    });
  });

  it('decodes replay telemetry and rejects malformed Writing data without another dispatch', async () => {
    const { port, calls, stored } = fixture();
    const command = {
      ...metadata(new AbortController().signal),
      operation: 'writing.task2.grade' as const,
      input: {
        question: 'Discuss the topic.',
        topic: 'education',
        essay: 'A clear essay.',
      },
      idempotencyKey: 'replay-key',
    };
    const first = await port.execute(command);
    const key = 'writing.task2.grade:replay-key';
    stored.set(key, { ...first, aiProcessingMs: 17 });

    await expect(port.execute(command)).resolves.toMatchObject({
      data: writingData,
      downstreamMs: 0,
      aiProcessingMs: 17,
      idempotentReplay: true,
    });
    stored.set(key, {
      ...first,
      data: { ...writingData, overall_band: 10 },
    });
    await expect(port.execute(command)).rejects.toThrow(
      'stored Writing grading response is malformed',
    );
    expect(calls).toHaveLength(1);
  });

  it('replays a stored Writing v2 response from before error_priority existed', async () => {
    const { port, calls, stored } = fixture();
    const legacyData = {
      overall_band: 7,
      criteria: [
        'task_response',
        'coherence_cohesion',
        'lexical_resource',
        'grammatical_range_accuracy',
      ].map((id) => ({
        id,
        band: 7,
        band_reason: 'x'.repeat(4_000),
        strengths: [],
        areas_for_improvement: [],
        errors: [],
        suggestions: [],
        feedback_detail: [],
      })),
      overall_assessment: {
        summary: { overall: '', detail: [], cta: '' },
        progress: {
          status: '',
          error_recur: [],
          error_impro: [],
          error_new: [],
        },
      },
      data_micro: {},
    };
    const key = 'writing.v2.task2.grade:legacy-writing-v2-replay';
    const command = {
      ...metadata(new AbortController().signal),
      operation: 'writing.v2.task2.grade' as const,
      input: {
        question: 'Discuss the topic.',
        topic: 'education',
        essay: 'A clear essay.',
      },
      idempotencyKey: 'legacy-writing-v2-replay',
    };
    stored.set(key, {
      operation: 'writing.v2.task2.grade',
      data: legacyData,
      downstreamMs: 23,
    });

    const replay = await port.execute(command);

    expect(replay.data).toEqual(legacyData);
    expect(replay.data).not.toHaveProperty('error_priority');
    expect(replay).toMatchObject({
      downstreamMs: 0,
      idempotentReplay: true,
    });

    const microExercise = { prompt: '', question_type: '', comments: [] };
    const rejectsMalformedReplay = async (data: unknown) => {
      stored.set(key, {
        operation: 'writing.v2.task2.grade',
        data,
        downstreamMs: 23,
      });
      await expect(port.execute(command)).rejects.toThrow(
        'stored Writing grading response is malformed',
      );
    };
    await rejectsMalformedReplay({
      ...legacyData,
      criteria: legacyData.criteria.map((criterion, index) =>
        index === 0
          ? { ...criterion, band_reason: 'x'.repeat(4_001) }
          : criterion,
      ),
    });
    await rejectsMalformedReplay({
      ...legacyData,
      data_micro: { ['t'.repeat(4_001)]: { LR03: microExercise } },
    });
    await rejectsMalformedReplay({
      ...legacyData,
      data_micro: {
        lexical_resource: { ['c'.repeat(4_001)]: microExercise },
      },
    });
    expect(calls).toHaveLength(0);
  });

  it('passes the normalized request environment to idempotency execution (#2402)', async () => {
    const { port, executions } = fixture();
    const input = {
      question: 'Describe the chart.',
      chart_type: 'Bar Chart' as const,
      essay: 'A clear essay.',
      image_url: 'https://example.com/chart.png',
    };

    await port.execute({
      ...metadata(new AbortController().signal),
      environment: 'sandbox',
      operation: 'writing.task1.grade',
      input,
      idempotencyKey: 'env-key-1',
    });
    await port.execute({
      ...metadata(new AbortController().signal),
      environment: 'development',
      operation: 'writing.task1.grade',
      input,
      idempotencyKey: 'env-key-2',
    });

    expect(executions[0]).toMatchObject({ environment: 'sandbox' });
    expect(executions[1]).toMatchObject({ environment: 'production' });
  });

  it('hands the dispatch result to onAiServiceResultAvailable before persistence (#498)', async () => {
    const { port } = fixture();
    const onAiServiceResultAvailable = jest.fn();

    await port.execute({
      ...metadata(new AbortController().signal),
      operation: 'writing.task1.grade',
      input: {
        question: 'Describe the chart.',
        chart_type: 'Bar Chart' as const,
        essay: 'A clear essay.',
        image_url: 'https://example.com/chart.png',
      },
      idempotencyKey: 'result-available-key',
      onAiServiceResultAvailable,
    });

    expect(onAiServiceResultAvailable).toHaveBeenCalledTimes(1);
    expect(onAiServiceResultAvailable).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'writing.task1.grade',
        data: writingData,
        downstreamMs: 23,
      }),
    );
  });
});
