import { Type } from '@sinclair/typebox';

import { parseRequestParams } from './parse-request-params';

const ParamsSchema = Type.Object(
  { exercise_id: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);

describe('parseRequestParams', () => {
  it('returns the declared path parameters', () => {
    expect(parseRequestParams(ParamsSchema, { exercise_id: 'abc' })).toEqual({
      exercise_id: 'abc',
    });
  });

  const rejected: ReadonlyArray<readonly [string, unknown]> = [
    ['a missing parameter', {}],
    ['an undeclared parameter', { exercise_id: 'abc', other: 'x' }],
    ['a wrong type', { exercise_id: 42 }],
    ['undefined params', undefined],
  ];

  it.each(rejected)('rejects %s with INVALID_REQUEST', (_label, params) => {
    let caught: unknown;
    try {
      parseRequestParams(ParamsSchema, params);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'INVALID_REQUEST' });
  });
});
