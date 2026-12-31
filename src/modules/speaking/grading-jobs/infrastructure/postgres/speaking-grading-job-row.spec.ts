import { isRecord } from '@/common/is-record';
import type { SpeakingV2QuestionResult } from '@/contracts/speaking/v2/question-result';
import { SpeakingV2ErrorPrioritySchema } from '@/contracts/speaking/v2/response.shared';
import { parseSpeakingV2QuestionResult } from '@/downstream/speaking/speaking-v2-question-response.adapter';
import {
  type SpeakingGradingJobRow,
  isKeyUniquenessViolation,
  mapJob,
} from '@/modules/speaking/grading-jobs/infrastructure/postgres/speaking-grading-job-row';
import { Value } from '@sinclair/typebox/value';
import { fixtureJson } from '../../../../../../test/support/fixtures/json-fixtures';

function row(result: SpeakingGradingJobRow['result']): SpeakingGradingJobRow {
  return {
    jobId: 'sgj_01J00000000000000000000001',
    organizationId: 'org_test',
    endUserId: 'user_test',
    environment: 'production',
    identityMode: 'declared_id',
    apiKeyId: 'ak_test',
    maxConcurrent: 4,
    quotaTracked: true,
    quotaUnverified: false,
    audioAssetId: 'aud_01J00000000000000000000001',
    part: 1,
    questionId: 'p1_hometown',
    promptText: null,
    testType: null,
    testCode: null,
    partResultId: null,
    idempotencyKey: null,
    status: 'succeeded',
    leaseExpiresAt: null,
    dispatchStartedAt: null,
    result,
    errorCode: null,
    errorMessage: null,
    errorRetryable: null,
    createdAt: new Date('2026-11-08T12:00:00.000Z'),
    completedAt: null,
  };
}

describe('stored Speaking grading job results', () => {
  it('reads a pre-error_priority result with an empty list', () => {
    const current = resultWithPriorities([]);
    const legacy: NonNullable<SpeakingGradingJobRow['result']> = { ...current };
    delete legacy.error_priority;

    expect(mapJob(row(legacy))?.result?.error_priority).toEqual([]);
  });

  it('keeps priorities in a current stored result', () => {
    const priorities = prioritySample('question_result');
    const result = resultWithPriorities(priorities);

    expect(mapJob(row(result))?.result?.error_priority).toHaveLength(1);
  });
});

describe('Speaking grading job idempotency key violations', () => {
  it.each([
    ['speaking_grading_jobs_org_env_user_key_idx', true],
    ['speaking_grading_jobs_org_user_key_idx', false],
    ['speaking_grading_jobs_pkey', false],
    ['other_unique_index', false],
  ])('classifies the %s constraint', (constraint, expected) => {
    const error = {
      name: 'PrismaClientKnownRequestError',
      code: 'P2010',
      meta: {
        driverAdapterError: {
          cause: {
            originalCode: '23505',
            originalMessage: `duplicate key violates unique constraint "${constraint}"`,
          },
        },
      },
    };

    expect(isKeyUniquenessViolation(error)).toBe(expected);
  });
});

function prioritySample(
  resultType: string,
): SpeakingV2QuestionResult['error_priority'] {
  const sample = fixtureJson(
    'ai-speaking',
    'grading-v2-error-priority.provider-sample.json',
  );
  if (!isRecord(sample)) {
    throw new Error(`provider priority sample has no ${resultType}`);
  }
  const priorities = sample[resultType];
  if (!Value.Check(SpeakingV2ErrorPrioritySchema, priorities)) {
    throw new Error(`provider priority sample has no ${resultType}`);
  }
  return Value.Parse(SpeakingV2ErrorPrioritySchema, priorities);
}

function resultWithPriorities(
  value: SpeakingV2QuestionResult['error_priority'],
) {
  const body = fixtureJson('ai-speaking', 'grading-v2-question-post.200.json');
  if (!isRecord(body) || !isRecord(body['data'])) {
    throw new Error('provider fixture has no data object');
  }
  body['data']['error_priority'] = value;
  return parseSpeakingV2QuestionResult(body);
}
