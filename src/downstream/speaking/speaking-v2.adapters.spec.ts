import { Blob } from 'node:buffer';

import { AppError } from '@/common/errors/app-error';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import { resultWithId } from '../../../test/support/speaking/speaking-v2-fixtures';
import {
  speakingV2PartGetAdapter,
  speakingV2PartGradingAdapter,
  speakingV2QuestionGradingAdapter,
  speakingV2ResponseGetAdapter,
  speakingV2TestGetAdapter,
  speakingV2TestGradingAdapter,
} from './speaking-v2.adapters';

const context = createRequestContext({
  requestId: 'req_01M2MNRPCGCT96P54KDBE82MH7',
  receivedAt: new Date(),
  deadlineMs: 5_000,
  organizationId: 'org_acme',
  userId: 'student-1',
  identityMode: 'declared_id',
  scopes: [],
});

const audio = {
  blob: new Blob(['synthetic audio']),
  filename: 'answer.wav',
  contentType: 'audio/wav',
};

const SPELLINGS = [
  ['practice', 'Practice'],
  ['full_test', 'Full-test'],
] as const;

// The provider spells test_type `Practice` / `Full-test` on every request
// (contract v2.4 section 3); the public `/v2` value is `practice` / `full_test`.
describe('Speaking /v2 request test_type spelling', () => {
  it.each(SPELLINGS)(
    'question grade sends %s as %s',
    (publicValue, providerValue) => {
      const request = speakingV2QuestionGradingAdapter.buildRequest(
        { audio, part: 1, questionId: 'q1', testType: publicValue },
        context,
      );

      expect(request.body).toMatchObject({
        kind: 'multipart',
        fields: { test_type: providerValue },
      });
    },
  );

  it.each(SPELLINGS)(
    'Part aggregation sends %s as %s',
    (publicValue, providerValue) => {
      const request = speakingV2PartGradingAdapter.buildRequest(
        { part_result_id: 'part-1', test_type: publicValue },
        context,
      );

      expect(request.body).toEqual({
        part_result_id: 'part-1',
        test_type: providerValue,
      });
    },
  );

  it.each(SPELLINGS)(
    'Test aggregation sends %s as %s',
    (publicValue, providerValue) => {
      const request = speakingV2TestGradingAdapter.buildRequest(
        {
          test_id: 'test-1',
          test_type: publicValue,
          part_result_ids: ['part-1'],
        },
        context,
      );

      expect(request.body).toEqual({
        test_id: 'test-1',
        test_type: providerValue,
        part_result_ids: ['part-1'],
      });
    },
  );

  it('omits test_type from an aggregation that did not declare one', () => {
    const request = speakingV2PartGradingAdapter.buildRequest(
      { part_result_id: 'part-1' },
      context,
    );

    expect(request.body).toEqual({ part_result_id: 'part-1' });
  });
});

describe('Speaking /v2 result identity', () => {
  const parsePart = (requested: string, returned: unknown) =>
    speakingV2PartGradingAdapter.parseResponse(
      {
        status: 200,
        headers: {},
        body: resultWithId(
          'grading-v2-part-post.200.json',
          'part_result_id',
          returned,
        ),
      },
      { part_result_id: requested },
    ).meta.part_result_id;
  const parseTest = (requested: string, returned: unknown) =>
    speakingV2TestGradingAdapter.parseResponse(
      {
        status: 200,
        headers: {},
        body: resultWithId(
          'grading-v2-test-post.200.json',
          'test_id',
          returned,
        ),
      },
      { test_id: requested, part_result_ids: ['part-1'] },
    ).meta.test_id;
  const ok = (body: Record<string, unknown>) => ({
    status: 200,
    headers: {},
    body,
  });
  const getResponse = (requested: string, returned: unknown) =>
    speakingV2ResponseGetAdapter.parseResponse(
      ok(
        resultWithId(
          'grading-v2-question-get.200.json',
          'response_id',
          returned,
        ),
      ),
      { response_id: requested },
    ).meta.response_id;
  const getPart = (requested: string, returned: unknown) =>
    speakingV2PartGetAdapter.parseResponse(
      ok(
        resultWithId(
          'grading-v2-part-get.200.json',
          'part_result_id',
          returned,
        ),
      ),
      { part_result_id: requested },
    ).meta.part_result_id;
  const getTest = (requested: string, returned: unknown) =>
    speakingV2TestGetAdapter.parseResponse(
      ok(resultWithId('grading-v2-test-get.200.json', 'test_id', returned)),
      { test_id: requested },
    ).meta.test_id;

  describe.each([
    ['Part grading', 'part_result_id', parsePart],
    ['Test grading', 'test_id', parseTest],
    // #2173: a stored-result read is bound to its path ID the same way.
    ['response GET', 'response_id', getResponse],
    ['Part GET', 'part_result_id', getPart],
    ['Test GET', 'test_id', getTest],
  ])('%s %s', (_operation, idField, parse) => {
    it('accepts the requested ID', () => {
      expect(parse('mine', 'mine')).toBe('mine');
    });

    // The parsed result drops invisible characters, so comparing it would
    // refuse a correct echo of an ID the request schema accepts.
    it('accepts an exact echo that holds an invisible character', () => {
      expect(parse('mi\u200bne', 'mi\u200bne')).toBe('mine');
    });

    it.each([
      ['another ID', 'theirs'],
      ['another letter case', 'MINE'],
      ['an ID equal only once cleaned', 'mi\u200bne'],
    ])('refuses %s without naming either ID', (_label, returned) => {
      let thrown: unknown;
      try {
        parse('mine', returned);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(AppError);
      expect(thrown).toMatchObject({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        retryable: false,
        diagnostic: `response ${idField} does not match the requested ${idField}`,
      });
    });
  });

  it('refuses a Test result that names no Test', () => {
    expect(() => parseTest('mine', null)).toThrow(AppError);
  });

  it.each([
    ['response GET', getResponse],
    ['Part GET', getPart],
    ['Test GET', getTest],
  ])('refuses a %s result that names no resource', (_operation, parse) => {
    expect(() => parse('mine', null)).toThrow(AppError);
  });

  it.each([
    [
      'response GET',
      speakingV2ResponseGetAdapter,
      'grading-v2-question-get.200.json',
      'response_id',
    ],
    [
      'Part GET',
      speakingV2PartGetAdapter,
      'grading-v2-part-get.200.json',
      'part_result_id',
    ],
    [
      'Test GET',
      speakingV2TestGetAdapter,
      'grading-v2-test-get.200.json',
      'test_id',
    ],
  ] as const)(
    'fails closed when the %s parser is not given the requested ID',
    (_operation, adapter, fixture, idField) => {
      let thrown: unknown;
      try {
        adapter.parseResponse(ok(resultWithId(fixture, idField, 'mine')));
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toMatchObject({ code: 'INTERNAL_ERROR' });
    },
  );
});
