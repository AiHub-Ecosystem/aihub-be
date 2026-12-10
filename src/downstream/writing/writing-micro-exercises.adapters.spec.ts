import { isRecord } from '@/common/is-record';
import { type CreatePracticeSessionExerciseInput } from '@/contracts/writing/v2/exercises';
import {
  context,
  fixtureRecord,
} from '../../../test/support/writing/writing-micro-exercises.adapters.spec-support';
import { createPracticeSessionExerciseAdapter } from './writing-micro-exercises.adapters';

describe('createPracticeSessionExerciseAdapter', () => {
  it('keeps the provider session stable and isolates every owner and environment', () => {
    const input = {
      session_id: '11111111-1111-4111-8111-111111111111',
      exercise_index: 2,
      topic: 'Environment',
      writing_task: 2,
      criterion: 'coherence_cohesion',
      error_code: 'CC03',
      reference: {
        prompt: 'Connect the conclusions.',
        question_type: 'agree_disagree',
        comments: [{ quote: 'However,', explanation: 'Use a conclusion.' }],
      },
    } satisfies CreatePracticeSessionExerciseInput;
    const owner = { ...context, environment: 'production' };
    const first = createPracticeSessionExerciseAdapter.buildRequest(
      input,
      owner,
    );
    expect(isRecord(first.body) && first.body['session_id']).toMatch(
      /^[\da-f]{64}$/,
    );
    expect(first.body).toMatchObject({
      references: [
        {
          question: {
            prompt: input.reference.prompt,
            question_type: 'agree_disagree',
            image: null,
          },
          comments: input.reference.comments,
        },
      ],
    });
    expect(
      createPracticeSessionExerciseAdapter.buildRequest(input, owner),
    ).toEqual(first);

    const owners = [
      owner,
      { ...owner, organizationId: 'org_other' },
      { ...owner, userId: 'learner_43' },
      { ...owner, environment: 'sandbox' },
    ];
    const ids = owners.map((identity) => {
      const { body } = createPracticeSessionExerciseAdapter.buildRequest(
        input,
        identity,
      );
      return isRecord(body) ? body['session_id'] : undefined;
    });
    expect(new Set(ids).size).toBe(owners.length);
  });

  it('rejects an unknown type in the plan', () => {
    const body = fixtureRecord('micro-session-v3-gap-filling.response.json');
    expect(() =>
      createPracticeSessionExerciseAdapter.parseResponse({
        status: 200,
        headers: {},
        body: {
          ...body,
          planned_types: ['gap_filling', 'unrecognized', 'short_writing'],
        },
      }),
    ).toThrow('AI service returned an unexpected response shape');
  });
});
