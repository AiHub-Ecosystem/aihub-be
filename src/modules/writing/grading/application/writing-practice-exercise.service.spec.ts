import { AppError } from '@/common/errors/app-error';

import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import {
  deriveWritingPracticeExerciseId,
  practiceExerciseContentEqual,
} from './writing-practice-exercise-identity';
import { WritingPracticeExerciseSnapshots } from './writing-practice-exercise.service';

const owner: WritingPracticeExerciseOwner = {
  environment: 'sandbox',
  organizationId: 'org_acme',
  endUserId: 'learner_42',
};

function providerResult(): {
  data: {
    meta: Record<string, unknown>;
    exercise: {
      questions_no: number;
      question_text: string;
      correct: string[];
    }[];
    planned_types: string[];
  };
} {
  return {
    data: {
      meta: {
        id: 'provider-1',
        type: 'gap_filling',
        instruction: 'Fill the gaps.',
      },
      exercise: [
        {
          questions_no: 1,
          question_text: 'It is ____.',
          correct: ['increasing'],
        },
      ],
      planned_types: ['gap_filling', 'short_writing', 'reorder'],
    },
  };
}

function exerciseIdOf(result: ReturnType<typeof providerResult>): string {
  return result.data.meta['exercise_id'] as string;
}

describe('WritingPracticeExerciseSnapshots', () => {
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

describe('deriveWritingPracticeExerciseId', () => {
  it('is deterministic for the same owner, session and index', () => {
    const first = deriveWritingPracticeExerciseId(owner, 'session-a', 2);
    const second = deriveWritingPracticeExerciseId(
      { ...owner },
      'SESSION-A',
      2,
    );

    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each([
    ['environment', { ...owner, environment: 'production' }, 'session-a', 2],
    ['organization', { ...owner, organizationId: 'org_other' }, 'session-a', 2],
    ['end user', { ...owner, endUserId: 'learner_43' }, 'session-a', 2],
    ['session', owner, 'session-b', 2],
    ['index', owner, 'session-a', 3],
  ] as const)('changes with the %s', (_label, other, sessionId, index) => {
    expect(deriveWritingPracticeExerciseId(other, sessionId, index)).not.toBe(
      deriveWritingPracticeExerciseId(owner, 'session-a', 2),
    );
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
