import { AppError } from '@/common/errors/app-error';

import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import { practiceExerciseContentEqual } from './writing-practice-exercise-identity';
import { WritingPracticeExerciseSnapshots } from './writing-practice-exercise.service';

const owner: WritingPracticeExerciseOwner = {
  environment: 'sandbox',
  organizationId: 'org_acme',
  endUserId: 'learner_42',
};

function providerResult(): {
  data: {
    meta: Record<string, unknown>;
    exercise: Record<string, unknown>[];
    planned_types: string[];
  };
} {
  return {
    data: {
      meta: {
        id: 'provider-1',
        type: 'gap_filling',
        ai_grading: 'AI feedback',
        difficulty: 'intermediate',
        topic: 'education',
        instruction: 'Fill the gaps.',
        number_of_questions: 1,
        rationale_for_exercise: null,
        error_code: 'GRA01',
      },
      exercise: [
        {
          questions_no: 1,
          question_text: 'It is ____.',
          question_image: null,
          explanation: 'Complete the sentence.',
          correct: ['increasing'],
        },
      ],
      planned_types: ['gap_filling', 'short_writing', 'reorder'],
    },
  };
}

function longWritingProviderResult(): {
  data: {
    meta: Record<string, unknown>;
    exercise: Record<string, unknown>[];
  };
} {
  return {
    data: {
      meta: {
        id: 'provider-long-1',
        type: 'long_writing',
        ai_grading: 'AI feedback',
        error_code: ['GRA01', 'COH01'],
        difficulty: 'intermediate',
        topic: 'education',
        instruction: 'Write an essay.',
        number_of_questions: 1,
      },
      exercise: [
        {
          questions_no: 1,
          question_text: 'Discuss the topic.',
          question_image: null,
          explanation: 'Essay question.',
          hint: [],
          correct: {
            sample_answer: 'A sample essay.',
            ai_grading_rubric: 'Reward clarity.',
          },
        },
      ],
    },
  };
}

function exerciseIdOf(result: ReturnType<typeof providerResult>): string {
  return result.data.meta['exercise_id'] as string;
}

describe('WritingPracticeExerciseSnapshots', () => {
  it('stores and reopens a standalone long-writing snapshot without session fields', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    const snapshots = new WritingPracticeExerciseSnapshots(repository);
    const hooks = snapshots.hooksForStandalone(owner);
    const result = longWritingProviderResult();

    await hooks.beforeResultStored(result);

    const exerciseId = result.data.meta['exercise_id'];
    expect(exerciseId).toMatch(/^[0-9a-f-]{36}$/);
    await hooks.completionWrite(result)(undefined);
    const saved = await repository.findByIdForOwner(
      owner,
      exerciseId as string,
    );
    expect(saved).toMatchObject({
      environment: owner.environment,
      organizationId: owner.organizationId,
      endUserId: owner.endUserId,
      exerciseId,
      plannedTypes: [],
    });
    expect(saved).not.toHaveProperty('sessionId');
    expect(saved).not.toHaveProperty('exerciseIndex');
    await expect(snapshots.get(owner, exerciseId as string)).resolves.toEqual({
      meta: result.data.meta,
      exercise: result.data.exercise,
    });
    await expect(
      snapshots.getStandaloneMicro(owner, exerciseId as string),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('keeps the public read narrow while practice flows can read standalone micro-exercises', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    const snapshots = new WritingPracticeExerciseSnapshots(repository);
    const exerciseId = '55555555-5555-4555-8555-555555555555';
    const meta = {
      id: 'provider-micro-1',
      type: 'gap_filling',
      ai_grading: 'AI feedback',
      difficulty: 'intermediate',
      topic: 'education',
      instruction: 'Fill the gaps.',
      number_of_questions: 1,
      rationale_for_exercise: null,
      error_code: 'GRA01',
      exercise_id: exerciseId,
    };
    const exercise = [
      {
        questions_no: 1,
        question_text: 'It is ____.',
        question_image: null,
        explanation: 'Complete the sentence.',
        correct: ['increasing'],
      },
    ];
    repository.insert({
      ...owner,
      exerciseId,
      meta,
      exercise,
      plannedTypes: [],
    });

    await expect(
      snapshots.getStandaloneMicro(owner, exerciseId),
    ).resolves.toEqual({
      meta,
      exercise,
    });
    await expect(snapshots.get(owner, exerciseId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(snapshots.getForPractice(owner, exerciseId)).resolves.toEqual({
      meta,
      exercise,
    });
    await expect(
      snapshots.getForPractice(
        { ...owner, organizationId: 'org_other' },
        exerciseId,
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      snapshots.getStandaloneMicro(
        { ...owner, organizationId: 'org_other' },
        exerciseId,
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('stores an explicitly selected standalone micro snapshot with no session plan', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    const snapshots = new WritingPracticeExerciseSnapshots(repository);
    const hooks = snapshots.hooksForStandaloneMicro(owner);
    const { planned_types: _plannedTypes, ...data } = providerResult().data;
    const result = { data };

    await hooks.beforeResultStored(result);

    const exerciseId = result.data.meta['exercise_id'] as string;
    expect(exerciseId).toMatch(/^[0-9a-f-]{36}$/);
    await hooks.completionWrite(result)(undefined);
    const saved = await repository.findByIdForOwner(owner, exerciseId);
    expect(saved).toMatchObject({ ...owner, exerciseId, plannedTypes: [] });
    expect(saved).not.toHaveProperty('sessionId');
    await expect(
      snapshots.getStandaloneMicro(owner, exerciseId),
    ).resolves.toEqual({
      meta: result.data.meta,
      exercise: result.data.exercise,
    });
  });

  it('does not read a practice-session exercise through the standalone route', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    const snapshots = new WritingPracticeExerciseSnapshots(repository);
    const exerciseId = '66666666-6666-4666-8666-666666666666';
    repository.insert({
      ...owner,
      exerciseId,
      sessionId: '77777777-7777-4777-8777-777777777777',
      exerciseIndex: 1,
      meta: { type: 'gap_filling' },
      exercise: [],
      plannedTypes: ['gap_filling', 'reorder', 'short_writing'],
    });

    await expect(
      snapshots.getStandaloneMicro(owner, exerciseId),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('assigns the deterministic exercise_id before storage', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    const snapshots = new WritingPracticeExerciseSnapshots(repository);
    const hooks = snapshots.hooksFor(owner, {
      session_id: '11111111-1111-4111-8111-111111111111',
      exercise_index: 1,
    });
    const result = providerResult();

    await hooks.beforeResultStored?.(result);

    expect(exerciseIdOf(result)).toMatch(/^[0-9a-f-]{36}$/);
    await hooks.completionWrite(result)(undefined);
    await expect(
      repository.findByIdForOwner(owner, exerciseIdOf(result)),
    ).resolves.toMatchObject({
      environment: 'sandbox',
      organizationId: 'org_acme',
      endUserId: 'learner_42',
      sessionId: '11111111-1111-4111-8111-111111111111',
      exerciseIndex: 1,
      plannedTypes: ['gap_filling', 'short_writing', 'reorder'],
    });
  });

  it('rejects a divergent provider response for a stored exercise', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    const snapshots = new WritingPracticeExerciseSnapshots(repository);
    const first = providerResult();
    const firstHooks = snapshots.hooksFor(owner, {
      session_id: '11111111-1111-4111-8111-111111111111',
      exercise_index: 1,
    });
    await firstHooks.beforeResultStored?.(first);
    repository.insert({
      ...owner,
      exerciseId: exerciseIdOf(first),
      sessionId: '11111111-1111-4111-8111-111111111111',
      exerciseIndex: 1,
      meta: first.data.meta,
      exercise: first.data.exercise,
      plannedTypes: first.data.planned_types,
    });

    const divergent = providerResult();
    divergent.data.exercise = [
      { questions_no: 1, question_text: 'Changed.', correct: ['decreasing'] },
    ];
    await expect(
      firstHooks.beforeResultStored?.(divergent),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_CONTRACT_VIOLATION' });
  });

  it('accepts the stored exercise again when only the plan grew', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    const snapshots = new WritingPracticeExerciseSnapshots(repository);
    const hooks = snapshots.hooksFor(owner, {
      session_id: '22222222-2222-4222-8222-222222222222',
      exercise_index: 2,
    });
    const first = providerResult();
    await hooks.beforeResultStored?.(first);
    repository.insert({
      ...owner,
      exerciseId: exerciseIdOf(first),
      sessionId: '22222222-2222-4222-8222-222222222222',
      exerciseIndex: 2,
      meta: first.data.meta,
      exercise: first.data.exercise,
      plannedTypes: first.data.planned_types,
    });

    const reopened = providerResult();
    reopened.data.planned_types = [
      'gap_filling',
      'short_writing',
      'reorder',
      'annotation',
    ];
    await expect(hooks.beforeResultStored?.(reopened)).resolves.toBeUndefined();
    expect(reopened.data.meta).toMatchObject({
      exercise_id: exerciseIdOf(first),
    });
  });

  it('reads a stored exercise back for its owner only', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    const snapshots = new WritingPracticeExerciseSnapshots(repository);
    const hooks = snapshots.hooksFor(owner, {
      session_id: '33333333-3333-4333-8333-333333333333',
      exercise_index: 1,
    });
    const result = providerResult();
    await hooks.beforeResultStored?.(result);
    const exerciseId = exerciseIdOf(result);
    repository.insert({
      ...owner,
      exerciseId,
      sessionId: '33333333-3333-4333-8333-333333333333',
      exerciseIndex: 1,
      meta: result.data.meta,
      exercise: result.data.exercise,
      plannedTypes: result.data.planned_types,
    });

    await expect(snapshots.get(owner, exerciseId)).resolves.toEqual({
      meta: result.data.meta,
      exercise: result.data.exercise,
      planned_types: result.data.planned_types,
    });
    await expect(
      snapshots.get({ ...owner, organizationId: 'org_other' }, exerciseId),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      snapshots.get({ ...owner, endUserId: 'learner_43' }, exerciseId),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(snapshots.get(owner, 'not-a-uuid')).rejects.toBeInstanceOf(
      AppError,
    );
    await expect(snapshots.get(owner, 'not-a-uuid')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('exercise identity', () => {
  it('draws a UUID for a new exercise and keeps it on reopen', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    const snapshots = new WritingPracticeExerciseSnapshots(repository);
    const input = {
      session_id: '11111111-1111-4111-8111-111111111111',
      exercise_index: 1,
    };
    const first = providerResult();
    const firstHooks = snapshots.hooksFor(owner, input);
    await firstHooks.beforeResultStored?.(first);
    const firstId = exerciseIdOf(first);
    expect(firstId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    await firstHooks.completionWrite(first)(undefined);

    const reopened = providerResult();
    const reopenedHooks = snapshots.hooksFor(owner, input);
    await reopenedHooks.beforeResultStored?.(reopened);
    expect(exerciseIdOf(reopened)).toBe(firstId);
    // The completion answers the envelope a replay serves, carrying the
    // stored id.
    await reopenedHooks.completionWrite(reopened)(undefined);
    expect(exerciseIdOf(reopened)).toBe(firstId);
  });

  it('converges on the stored id when two requests race', async () => {
    const repository = new InMemoryWritingPracticeExerciseRepository();
    const snapshots = new WritingPracticeExerciseSnapshots(repository);
    const input = {
      session_id: '22222222-2222-4222-8222-222222222222',
      exercise_index: 1,
    };
    // Both hooks resolve before either stores, as two concurrent requests do.
    const winner = providerResult();
    const loser = providerResult();
    const winnerHooks = snapshots.hooksFor(owner, input);
    const loserHooks = snapshots.hooksFor(owner, input);
    await winnerHooks.beforeResultStored?.(winner);
    await loserHooks.beforeResultStored?.(loser);
    const winnerId = exerciseIdOf(winner);
    expect(exerciseIdOf(loser)).not.toBe(winnerId);

    await winnerHooks.completionWrite(winner)(undefined);
    await loserHooks.completionWrite(loser)(undefined);
    expect(exerciseIdOf(loser)).toBe(winnerId);
    expect(repository.snapshotById(winnerId)).toBeDefined();
  });
});

describe('practiceExerciseContentEqual', () => {
  const meta = { id: 'provider-1', type: 'gap_filling', instruction: 'Fill' };
  const exercise = [
    { questions_no: 1, question_text: 'The ____ is.', correct: ['increasing'] },
  ];

  it('ignores planned_types and the AIHUB exercise_id', () => {
    expect(
      practiceExerciseContentEqual(
        { meta, exercise, plannedTypes: ['gap_filling'] },
        {
          meta: { ...meta, exercise_id: 'assigned-by-aihub' },
          exercise,
          plannedTypes: ['gap_filling', 'short_writing'],
        },
      ),
    ).toBe(true);
  });

  it('ignores JSON key order', () => {
    expect(
      practiceExerciseContentEqual(
        { meta, exercise, plannedTypes: [] },
        {
          meta: { instruction: 'Fill', type: 'gap_filling', id: 'provider-1' },
          exercise: [
            {
              correct: ['increasing'],
              question_text: 'The ____ is.',
              questions_no: 1,
            },
          ],
          plannedTypes: [],
        },
      ),
    ).toBe(true);
  });

  it.each([
    ['meta instruction', { ...meta, instruction: 'Other' }, exercise],
    ['provider id', { ...meta, id: 'provider-2' }, exercise],
    ['exercise row', meta, [{ ...exercise[0], question_text: 'Changed.' }]],
    ['answer key', meta, [{ ...exercise[0], correct: ['decreasing'] }]],
  ] as const)('differs on %s', (_label, otherMeta, otherExercise) => {
    expect(
      practiceExerciseContentEqual(
        { meta, exercise, plannedTypes: [] },
        { meta: otherMeta, exercise: otherExercise, plannedTypes: [] },
      ),
    ).toBe(false);
  });
});
