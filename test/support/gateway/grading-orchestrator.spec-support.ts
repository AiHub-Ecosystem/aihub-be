import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import { isRecord } from '@/common/is-record';
import type { RequestContext } from '@/common/request-context/request-context';
import {
  type SpeakingGradeResponse,
  SpeakingGradeResponseSchema,
} from '@/contracts/speaking/grading';
import type { GradeResponse } from '@/contracts/writing/grading';
import type { OperationDispatcherPort } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import {
  type CatalogLookup,
  GradingOrchestrator,
} from '@/modules/gateway/graded-request/application/grading-orchestrator';
import type {
  GradingOrchestratorPort,
  GradingRequestMetadata,
} from '@/modules/gateway/graded-request/application/grading-orchestrator.port';
import type {
  IdempotencyExecution,
  IdempotencyExecutionInput,
  IdempotencyReplayDecoder,
  IdempotencyServicePort,
  IdempotencyWork,
} from '@/modules/idempotency/application/idempotency-service.port';
import { Value } from '@sinclair/typebox/value';

export const writingData: GradeResponse = {
  overall_band: 7,
  language: 'vi',
  criteria: [
    {
      id: 'task_achievement',
      name: 'Task achievement',
      band: 7,
      band_reason: '',
      strengths: [],
      improvements: [],
    },
    {
      id: 'coherence_cohesion',
      name: 'Coherence',
      band: 7,
      band_reason: '',
      strengths: [],
      improvements: [],
    },
    {
      id: 'lexical_resource',
      name: 'Vocabulary',
      band: 7,
      band_reason: '',
      strengths: [],
      improvements: [],
    },
    {
      id: 'grammatical_range_accuracy',
      name: 'Grammar',
      band: 7,
      band_reason: '',
      strengths: [],
      improvements: [],
    },
  ],
  summary: '',
  suggestions: [],
  next_steps: [],
  annotations: [],
};

export const speakingData = speakingResponseFixture();
export const receivedAt = new Date('2026-09-27T04:00:00.000Z');

export function speakingResponseFixture(): SpeakingGradeResponse {
  const value: unknown = JSON.parse(
    readFileSync(
      join(__dirname, '../../fixtures/ai-speaking/grading.response.json'),
      'utf8',
    ),
  );
  if (!isRecord(value) || !('data' in value)) {
    throw new Error('Speaking response fixture must contain data');
  }
  return Value.Parse(SpeakingGradeResponseSchema, value['data']);
}

export function metadata(signal: AbortSignal): GradingRequestMetadata {
  return {
    requestId: 'req-183',
    receivedAt,
    signal,
    organizationId: 'org-183',
    apiKeyId: 'key-183',
    environment: 'production' as const,
    userId: 'user-183',
    identityMode: 'declared_id',
    scopes: ['writing.grade', 'speaking.grade'],
  };
}

export function fixture(catalog: CatalogLookup = OPERATION_CATALOG) {
  const calls: Array<{
    operation: OperationId;
    input: unknown;
    context: RequestContext;
    abortedAtDispatch: boolean;
  }> = [];
  const executions: IdempotencyExecutionInput[] = [];
  const stored = new Map<string, unknown>();
  const workSignal = new AbortController().signal;
  const workDeadline = new Date('2026-09-27T04:02:00.000Z');
  const dispatcher = {
    dispatch: async (
      operation: OperationId,
      input: unknown,
      context: RequestContext,
    ) => {
      calls.push({
        operation,
        input,
        context,
        abortedAtDispatch: context.signal.aborted,
      });
      return {
        operation,
        data:
          operation === 'writing.v2.standalone-micro-exercises.create'
            ? {
                meta: {
                  id: 'provider-micro-1',
                  type: 'choose_from_list',
                  ai_grading: 'AI feedback',
                  difficulty: 'intermediate',
                  topic: 'education',
                  instruction: 'Choose the right word.',
                  number_of_questions: 1,
                  rationale_for_exercise: null,
                  error_code: 'GRA01',
                },
                exercise: [
                  {
                    questions_no: 1,
                    question_text: 'Choose the correct answer.',
                    question_image: null,
                    explanation: 'Use the matching word.',
                    options: ['A', 'B'],
                    correct: 'A',
                  },
                ],
              }
            : operation.startsWith('writing.')
              ? writingData
              : speakingData,
        downstreamMs: 23,
      };
    },
  } as OperationDispatcherPort;
  const idempotency: IdempotencyServicePort = {
    async execute<T>(
      input: IdempotencyExecutionInput,
      work: IdempotencyWork<T>,
      decodeReplay: IdempotencyReplayDecoder<T>,
    ): Promise<IdempotencyExecution<T>> {
      executions.push(input);
      const key = `${input.operation}:${input.idempotencyKey}`;
      if (stored.has(key)) {
        return { result: decodeReplay(stored.get(key)), replay: true };
      }
      const result = await work({
        signal: workSignal,
        deadlineAt: workDeadline,
      });
      stored.set(key, result);
      return { result, replay: false };
    },
  };
  const port: GradingOrchestratorPort = new GradingOrchestrator(
    dispatcher,
    idempotency,
    catalog,
  );
  return { port, calls, executions, stored, workSignal, workDeadline };
}
