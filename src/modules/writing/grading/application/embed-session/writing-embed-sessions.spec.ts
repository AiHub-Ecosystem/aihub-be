import { TASK1_SAMPLE_IMAGE_URL } from '@/catalog/operations/operation-catalog';
import { AppError } from '@/common/errors/app-error';
import { hashOpaqueToken } from '@/common/security/opaque-token-issuer';
import { type RetainedWritingExerciseResponse } from '@/contracts/writing/v2/exercises';
import { WritingEmbedLearnerViewEnvelopeSchema } from '@/contracts/writing/v2/writing-embed-session';
import type { WritingEmbedSession } from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import type { WritingPracticeAttemptRepositoryPort } from '@/modules/writing/grading/application/writing-practice-attempt.port';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { Value } from '@sinclair/typebox/value';
import { fixtureJson } from '../../../../../../test/support/fixtures/json-fixtures';

const owner: WritingPracticeExerciseOwner = {
  environment: 'sandbox',
  organizationId: 'org_embed_fixture',
  endUserId: 'learner_embed_fixture',
};
const exerciseId = '11111111-1111-4111-8111-111111111111';
const embed = {
  embedId: 'embed_fixture',
  organizationId: owner.organizationId,
  environment: 'sandbox' as const,
  origins: ['https://parent.example'],
};

function dataFixture(name: string): RetainedWritingExerciseResponse {
  const body = fixtureJson('ai-writing', name);
  if (typeof body !== 'object' || body === null || !('data' in body))
    throw new Error('bad Writing fixture');
  return body.data as RetainedWritingExerciseResponse;
}

function createService(
  options: {
    readonly config?: typeof embed | null;
    readonly origins?: readonly string[];
    readonly exercise?: RetainedWritingExerciseResponse;
    readonly enabled?: boolean;
  } = {},
) {
  const config =
    options.config === undefined
      ? { ...embed, origins: options.origins ?? embed.origins }
      : options.config;
  const inserted: WritingEmbedSession[] = [];
  const attempts = {
    listForExercise: jest.fn(async () => []),
  } as unknown as WritingPracticeAttemptRepositoryPort;
  const attemptRecorder = {
    execute: jest.fn(),
  };
  const snapshots = {
    getForPractice: jest.fn(
      async () =>
        options.exercise ?? dataFixture('micro-gap_filling.response.json'),
    ),
  };
  const sessions = {
    insert: jest.fn(async (session: WritingEmbedSession) => {
      inserted.push(session);
    }),
    find: jest.fn(async (tokenHash: string) =>
      inserted.find((item) => item.tokenHash === tokenHash),
    ),
  };
  const configs = {
    findConfig: jest.fn(async () => config ?? undefined),
  };
  const service = new WritingEmbedSessions(
    configs as never,
    snapshots as never,
    sessions as never,
    attempts,
    { enabled: options.enabled ?? true },
    attemptRecorder as never,
  );
  return {
    service,
    inserted,
    attempts,
    attemptRecorder,
    snapshots,
    configs,
  };
}

describe('Writing embed session creation and learner view', () => {
  it('stores only a token hash and returns the same exercise with a fresh URL per call', async () => {
    const { service, inserted } = createService();
    const input = { owner, apiKeyHash: 'ab'.repeat(32), exerciseId };
    const first = await service.create(input);
    const second = await service.create(input);
    const firstToken = new URL(first.iframe_url).hash.slice('#token='.length);
    const secondToken = new URL(second.iframe_url).hash.slice('#token='.length);

    expect(first.exercise_id).toBe(exerciseId);
    expect(second.exercise_id).toBe(exerciseId);
    expect(first.iframe_url).toContain(
      'https://sandbox.aihubproduction.com/embed/writing-micro/v1/',
    );
    expect(firstToken).toHaveLength(43);
    expect(secondToken).toHaveLength(43);
    expect(firstToken).not.toBe(secondToken);
    expect(inserted).toHaveLength(2);
    expect(inserted.map((item) => item.tokenHash)).toEqual([
      hashOpaqueToken(firstToken),
      hashOpaqueToken(secondToken),
    ]);
    expect(JSON.stringify(inserted)).not.toContain(firstToken);
    expect(JSON.stringify(inserted)).not.toContain(secondToken);
  });

  it.each([
    ['missing configuration', null, undefined],
    ['empty origins', { ...embed, origins: [] }, undefined],
    ['unregistered origin', embed, 'https://other.example'],
    [
      'omitted origin with several registered',
      {
        ...embed,
        origins: ['https://parent.example', 'https://other.example'],
      },
      undefined,
    ],
  ])(
    'names parent_origin when %s is rejected',
    async (_case, config, parentOrigin) => {
      const { service } = createService({ config });
      let error: unknown;
      try {
        await service.create({
          owner,
          apiKeyHash: 'ab'.repeat(32),
          exerciseId,
          ...(parentOrigin === undefined ? {} : { parentOrigin }),
        });
      } catch (caught: unknown) {
        error = caught;
      }
      if (!(error instanceof AppError))
        throw new Error('expected invalid parent_origin error');
      expect(error.code).toBe('INVALID_REQUEST');
      expect(error.details?.['parent_origin']).toBe(
        'must name a registered Writing embed origin',
      );
    },
  );

  it('allows an omitted parent origin when exactly one is registered', async () => {
    const { service, inserted } = createService();
    await service.create({ owner, apiKeyHash: 'ab'.repeat(32), exerciseId });
    expect(inserted[0]?.parentOrigin).toBe('https://parent.example');
  });

  it('returns 404 for an exercise that the owner cannot read', async () => {
    const { service, snapshots } = createService();
    snapshots.getForPractice.mockRejectedValue(
      new AppError({ code: 'NOT_FOUND', message: 'missing', retryable: false }),
    );
    await expect(
      service.create({ owner, apiKeyHash: 'ab'.repeat(32), exerciseId }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('hides an exercise erased after session creation behind the session 401', async () => {
    const { service, snapshots } = createService();
    snapshots.getForPractice.mockRejectedValue(
      new AppError({ code: 'NOT_FOUND', message: 'missing', retryable: false }),
    );
    await expect(
      service.learnerView({
        ...owner,
        tokenHash: 'cd'.repeat(32),
        apiKeyHash: 'ab'.repeat(32),
        exerciseId,
        embedId: embed.embedId,
        parentOrigin: embed.origins[0]!,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Writing embed session is unavailable',
    });
  });

  it.each(['short_writing', 'long_writing'])(
    'creates a session for %s exercises',
    async (type) => {
      const exercise = {
        ...dataFixture('micro-gap_filling.response.json'),
        meta: { type },
      } as unknown as RetainedWritingExerciseResponse;
      const { service, inserted } = createService({ exercise });
      const created = await service.create({
        owner,
        apiKeyHash: 'ab'.repeat(32),
        exerciseId,
      });
      expect(created.exercise_id).toBe(exerciseId);
      expect(created.iframe_url).toContain('#token=');
      expect(inserted).toHaveLength(1);
    },
  );

  it('opens short_writing and long_writing through issueForExercise', async () => {
    const { service, inserted } = createService();
    const target = await service.prepareCreate(owner);
    for (const _type of ['short_writing', 'long_writing']) {
      const created = await service.issueForExercise({
        owner,
        apiKeyHash: 'ab'.repeat(32),
        exerciseId,
        target,
      });
      expect(created.exercise_id).toBe(exerciseId);
    }
    expect(inserted).toHaveLength(2);
  });

  it('validates the feature flag and parent origin in prepareCreate', async () => {
    const disabled = createService({ enabled: false });
    await expect(disabled.service.prepareCreate(owner)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    const missing = createService({ config: null });
    await expect(missing.service.prepareCreate(owner)).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      details: {
        parent_origin: 'must name a registered Writing embed origin',
      },
    });

    const valid = createService();
    await expect(valid.service.prepareCreate(owner)).resolves.toEqual({
      embedId: embed.embedId,
      parentOrigin: embed.origins[0],
    });
  });

  it('returns 403 when the tier flag is off', async () => {
    const { service } = createService({ enabled: false });
    await expect(
      service.create({ owner, apiKeyHash: 'ab'.repeat(32), exerciseId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('returns 400 naming parent_origin for a non-Writing environment', async () => {
    const { service, configs, inserted } = createService();
    let error: unknown;
    try {
      await service.create({
        owner: { ...owner, environment: 'development' },
        apiKeyHash: 'ab'.repeat(32),
        exerciseId,
      });
    } catch (caught: unknown) {
      error = caught;
    }
    if (!(error instanceof AppError))
      throw new Error('expected invalid parent_origin error');
    expect(error.code).toBe('INVALID_REQUEST');
    expect(error.httpStatus).toBe(400);
    expect(error.details?.['parent_origin']).toBe(
      'must name a registered Writing embed origin',
    );
    expect(configs.findConfig).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(0);
  });

  it.each([
    ['multiple_choice_single', 'micro-multiple_choice_single.response.json'],
    [
      'multiple_choice_multiple',
      'micro-multiple_choice_multiple.response.json',
    ],
    ['choose_from_list', 'micro-choose_from_list.response.json'],
    ['gap_filling', 'micro-session-v3-gap-filling.response.json'],
    ['annotation', 'micro-annotation.response.json'],
    ['reorder', 'micro-reorder.response.json'],
  ])('builds a strict learner view for %s', async (type, filename) => {
    const attemptRows = Array.from({ length: 25 }, (_, index) => ({
      attemptId: `attempt-${index}`,
      exerciseId,
      ...owner,
      answers: { '1': 'answer' },
      reportedScore: null,
      verifiedScore: { correctCount: 2, total: 10 },
      durationMs: null,
      completedAt: null,
      serverReceiptTime: new Date(
        1_800_000_000_000 - index * 1_000,
      ).toISOString(),
      status: 'verified' as const,
      answersFormat: 'by-question-number' as const,
    }));
    const listForExercise = jest.fn(async () => attemptRows);
    const attemptRepository = {
      listForExercise,
    } as unknown as WritingPracticeAttemptRepositoryPort;
    const getForPractice = jest.fn(async () => dataFixture(filename));
    const serviceWithAttempts = new WritingEmbedSessions(
      { findByEmbedId: jest.fn() } as never,
      { getForPractice } as never,
      { insert: jest.fn(), find: jest.fn() } as never,
      attemptRepository,
      { enabled: true },
      { execute: jest.fn() } as never,
    );
    const expiresAt = new Date(Date.now() + 60_000);
    const view = await serviceWithAttempts.learnerView({
      ...owner,
      tokenHash: 'cd'.repeat(32),
      apiKeyHash: 'ab'.repeat(32),
      exerciseId,
      embedId: embed.embedId,
      parentOrigin: embed.origins[0]!,
      expiresAt,
    });

    expect(view.exercise.meta.type).toBe(type);
    expect(view.expires_at).toBe(expiresAt.toISOString());
    expect(view.attempts).toHaveLength(20);
    expect(view.attempts.map((attempt) => attempt.attempt_id)).toEqual(
      attemptRows.slice(0, 20).map((attempt) => attempt.attemptId),
    );
    expect(
      Value.Check(WritingEmbedLearnerViewEnvelopeSchema, {
        data: view,
        meta: { request_id: 'req_test' },
      }),
    ).toBe(true);
    expect(
      Object.keys(view.exercise.meta).every((key) =>
        [
          'id',
          'type',
          'exercise_id',
          'topic',
          'instruction',
          'difficulty',
          'number_of_questions',
        ].includes(key),
      ),
    ).toBe(true);
    for (const question of view.exercise.exercise) {
      expect(
        Object.keys(question).every((key) =>
          [
            'questions_no',
            'question_text',
            'has_image',
            'options',
            'text_for_annotation',
            'hint',
          ].includes(key),
        ),
      ).toBe(true);
      expect(question).not.toHaveProperty('correct');
      expect(question).not.toHaveProperty('explanation');
    }
    for (const attempt of view.attempts) {
      expect(Object.keys(attempt).sort()).toEqual([
        'attempt_id',
        'completed_at',
        'score',
        'server_receipt_time',
        'status',
      ]);
      expect(attempt).toEqual(
        expect.objectContaining({ score: { correct_count: 2, total: 10 } }),
      );
      expect(
        attempt.score !== null && 'correct_count' in attempt.score
          ? Object.keys(attempt.score).sort()
          : [],
      ).toEqual(['correct_count', 'total']);
      expect(attempt).not.toHaveProperty('answers');
      expect(attempt).not.toHaveProperty('questions');
    }
    expect(getForPractice).toHaveBeenCalledWith(owner, exerciseId);
    expect(listForExercise).toHaveBeenCalledWith(
      owner,
      exerciseId,
      undefined,
      20,
    );
  });

  it.each([
    ['short_writing', 'micro-short_writing.response.json'],
    ['long_writing', 'longwriting.response.json'],
  ])(
    'builds a strict learner view for %s with no answer or rubric fields, has_image instead of question_image, and writing attempt scores',
    async (type, filename) => {
      const attemptRows = [
        {
          attemptId: 'attempt-verified',
          exerciseId,
          ...owner,
          answers: { '1': 'learner essay' },
          reportedScore: null,
          verifiedScore: null,
          aggregateTenths: 75,
          durationMs: null,
          completedAt: null,
          serverReceiptTime: new Date(1_800_000_001_000).toISOString(),
          status: 'verified' as const,
          answersFormat: 'by-question-number' as const,
        },
        {
          attemptId: 'attempt-unverified',
          exerciseId,
          ...owner,
          answers: { '1': 'ungraded essay' },
          reportedScore: null,
          verifiedScore: null,
          aggregateTenths: null,
          durationMs: null,
          completedAt: null,
          serverReceiptTime: new Date(1_800_000_000_000).toISOString(),
          status: 'unverified' as const,
          answersFormat: 'by-question-number' as const,
        },
      ];
      const source = dataFixture(filename);
      const imageUrl =
        'https://s3.wispace.app/aihub-sandbox-writing-charts/writing-charts/chart_01J00000000000000000000002/published';
      const withImage = {
        ...source,
        exercise: source.exercise.map((question, index) =>
          index === 0
            ? {
                ...(question as Record<string, unknown>),
                question_image: imageUrl,
              }
            : question,
        ),
      };
      const serviceWithWriting = new WritingEmbedSessions(
        { findByEmbedId: jest.fn() } as never,
        { getForPractice: jest.fn(async () => withImage) } as never,
        { insert: jest.fn(), find: jest.fn() } as never,
        { listForExercise: jest.fn(async () => attemptRows) } as never,
        { enabled: true },
        { execute: jest.fn() } as never,
      );
      const expiresAt = new Date(Date.now() + 60_000);
      const view = await serviceWithWriting.learnerView({
        ...owner,
        tokenHash: 'cd'.repeat(32),
        apiKeyHash: 'ab'.repeat(32),
        exerciseId,
        embedId: embed.embedId,
        parentOrigin: embed.origins[0]!,
        expiresAt,
      });

      expect(view.exercise.meta.type).toBe(type);
      expect(
        Value.Check(WritingEmbedLearnerViewEnvelopeSchema, {
          data: view,
          meta: { request_id: 'req_writing' },
        }),
      ).toBe(true);
      expect(view.exercise.exercise[0]?.has_image).toBe(true);
      for (const [index, question] of view.exercise.exercise.entries()) {
        expect(typeof question.has_image).toBe('boolean');
        expect(question.has_image).toBe(index === 0);
        expect(question).not.toHaveProperty('question_image');
      }
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain(imageUrl);
      for (const forbidden of [
        '"sample_answer"',
        '"ai_grading_rubric"',
        '"correct"',
        '"explanation"',
        '"note"',
        '"question_image"',
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
      expect(view.attempts).toEqual([
        {
          attempt_id: 'attempt-verified',
          completed_at: null,
          server_receipt_time: attemptRows[0]!.serverReceiptTime,
          status: 'verified',
          score: { aggregate: 7.5 },
        },
        {
          attempt_id: 'attempt-unverified',
          completed_at: null,
          server_receipt_time: attemptRows[1]!.serverReceiptTime,
          status: 'unverified',
          score: null,
        },
      ]);
    },
  );

  it('exposes only has_image and never leaks the stored question_image URL', async () => {
    const exercise = dataFixture('micro-task1-image.response.json');
    const source = exercise.exercise;
    const uploadedChartUrl =
      'https://s3.wispace.app/aihub-sandbox-writing-charts/writing-charts/chart_01J00000000000000000000001/published';
    const adjusted = {
      ...exercise,
      exercise: source.map((question, index) =>
        index === 0
          ? { ...question, question_image: uploadedChartUrl }
          : index === 1
            ? { ...question, question_image: TASK1_SAMPLE_IMAGE_URL }
            : index === 2
              ? {
                  ...question,
                  question_image: 'https://images.example/private',
                }
              : index === 3
                ? { ...question, question_image: null }
                : { ...question, question_image: '   ' },
      ),
    };
    const serviceWithImage = new WritingEmbedSessions(
      { findByEmbedId: jest.fn() } as never,
      { getForPractice: jest.fn(async () => adjusted) } as never,
      { insert: jest.fn(), find: jest.fn() } as never,
      { listForExercise: jest.fn(async () => []) } as never,
      { enabled: true },
      { execute: jest.fn() } as never,
    );
    const view = await serviceWithImage.learnerView({
      ...owner,
      tokenHash: 'cd'.repeat(32),
      apiKeyHash: 'ab'.repeat(32),
      exerciseId,
      embedId: embed.embedId,
      parentOrigin: embed.origins[0]!,
      expiresAt: new Date(Date.now() + 60_000),
    });

    expect(view.exercise.exercise[0]?.has_image).toBe(true);
    expect(view.exercise.exercise[1]?.has_image).toBe(true);
    expect(view.exercise.exercise[2]?.has_image).toBe(true);
    expect(view.exercise.exercise[3]?.has_image).toBe(false);
    expect(view.exercise.exercise[4]?.has_image).toBe(false);
    for (const question of view.exercise.exercise) {
      expect(question).not.toHaveProperty('question_image');
    }
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain(uploadedChartUrl);
    expect(serialized).not.toContain(TASK1_SAMPLE_IMAGE_URL);
    expect(serialized).not.toContain('https://images.example/private');
  });

  it('submits through the session owner and exercise and returns totals only', async () => {
    const { service, attemptRecorder } = createService();
    const session = {
      ...owner,
      tokenHash: 'cd'.repeat(32),
      apiKeyHash: 'ab'.repeat(32),
      exerciseId,
      embedId: embed.embedId,
      parentOrigin: embed.origins[0]!,
      expiresAt: new Date(Date.now() + 60_000),
    };
    const recorded = {
      attempt_id: 'attempt-1',
      exercise_id: exerciseId,
      answers: { '1': 'right' },
      reported_score: { correct_count: 1, total: 1 },
      verified_score: { correct_count: 1, total: 1 },
      duration_ms: 1200,
      completed_at: '2026-12-15T06:00:00.000Z',
      server_receipt_time: '2026-12-15T06:00:01.000Z',
      status: 'verified' as const,
      from_embed_session: true,
    };
    attemptRecorder.execute.mockResolvedValue(recorded);

    const result = await service.submitAttempt(session, {
      idempotencyKey: 'browser-key-1',
      requestId: 'req_submit',
      signal: new AbortController().signal,
      deadlineAt: new Date(Date.now() + 10_000),
      timeoutMs: 10_000,
      body: { answers: { '1': 'right' } },
    });

    expect(attemptRecorder.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        owner,
        exerciseId,
        idempotencyKey: 'browser-key-1',
        embedSession: true,
      }),
    );
    expect(Object.keys(result).sort()).toEqual([
      'attempt_id',
      'completed_at',
      'exercise_id',
      'score',
      'server_receipt_time',
      'status',
    ]);
    expect(result).toEqual({
      attempt_id: 'attempt-1',
      exercise_id: exerciseId,
      completed_at: '2026-12-15T06:00:00.000Z',
      server_receipt_time: '2026-12-15T06:00:01.000Z',
      status: 'verified',
      score: { correct_count: 1, total: 1 },
    });
    expect(result).not.toHaveProperty('answers');
    expect(result).not.toHaveProperty('from_embed_session');

    attemptRecorder.execute.mockRejectedValueOnce(
      new AppError({ code: 'NOT_FOUND', message: 'missing', retryable: false }),
    );
    await expect(
      service.submitAttempt(session, {
        idempotencyKey: 'browser-key-2',
        requestId: 'req_submit_missing',
        signal: new AbortController().signal,
        deadlineAt: new Date(Date.now() + 10_000),
        timeoutMs: 10_000,
        body: { answers: { '1': 'right' } },
      }),
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Writing embed session is unavailable',
    });
  });
});
