import { Type } from '@sinclair/typebox';

import {
  DETAILS_LIMIT,
  DIAGNOSTIC_LIMIT,
  describeValidationFailure,
} from './validation-failure-report';

const MARKER = 'private-marker';

const Schema = Type.Object(
  {
    'a/b~c': Type.Optional(Type.String()),
    answers: Type.Optional(
      Type.Record(Type.String(), Type.Object({ text: Type.String() })),
    ),
    pair: Type.Optional(
      Type.Tuple([Type.Object({ left: Type.String() }), Type.Integer()]),
    ),
    both: Type.Optional(
      Type.Intersect([
        Type.Object({ one: Type.String() }),
        Type.Object({ two: Type.Array(Type.String()) }),
      ]),
    ),
  },
  { additionalProperties: false },
);

function logged(value: unknown): unknown {
  return JSON.parse(describeValidationFailure(Schema, value).diagnostic);
}

describe('describeValidationFailure', () => {
  it.each([
    ['an unknown name', { [MARKER]: 1 }, '/*', 'ObjectAdditionalProperties'],
    [
      'an unknown name that looks like a pointer',
      { [`answers/${MARKER}`]: 1 },
      '/*',
      'ObjectAdditionalProperties',
    ],
    [
      'a record key, keeping the declared name under it',
      { answers: { [MARKER]: { text: 1 } } },
      '/answers/*/text',
      'String',
    ],
    [
      'a numeric record key, which is not an array index',
      { answers: { '4111111111111111': { text: 1 } } },
      '/answers/*/text',
      'String',
    ],
    ['nothing in a declared name', { 'a/b~c': 1 }, '/a~1b~0c', 'String'],
    [
      'nothing in a tuple item',
      { pair: [{ left: 1 }, 1] },
      '/pair/0/left',
      'String',
    ],
    [
      'nothing in an intersection',
      { both: { one: 'x', two: ['x', 1] } },
      '/both/two/1',
      'String',
    ],
    ['nothing at the root', MARKER, '/', 'Object'],
  ])('replaces %s', (_what, value, path, reason) => {
    expect(logged(value)).toMatchObject({
      paths: expect.arrayContaining([{ path, reason }]) as unknown,
    });
    expect(JSON.stringify(logged(value))).not.toMatch(
      new RegExp(`${MARKER}|4111`),
    );
  });

  it('replaces an inherited object name, which no schema declares', () => {
    expect(logged({ constructor: 1 })).toEqual({
      paths: [{ path: '/*', reason: 'ObjectAdditionalProperties' }],
    });
  });

  it('keeps the pointer and message of every failure within the limits', () => {
    const { details } = describeValidationFailure(Schema, {
      'a/b~c': 1,
      extra: 1,
    });

    expect(details).toEqual({
      '/a~1b~0c': 'Expected string',
      '/extra': 'Unexpected property',
    });
  });

  it('drops a name too long to repeat without losing the other failures', () => {
    const { details } = describeValidationFailure(Schema, {
      ['x'.repeat(100_000)]: 1,
      'a/b~c': 1,
    });

    expect(details).toEqual({
      '/*': 'Unexpected property',
      '/a~1b~0c': 'Expected string',
    });
  });

  it.each([
    ['many failures', 'n'],
    ['many failures with wide multibyte names', '€'.repeat(150)],
  ])('stops both reports inside their limits for %s', (_what, name) => {
    const report = describeValidationFailure(
      Type.Object({
        list: Type.Array(Type.Object({}, { additionalProperties: false })),
      }),
      { list: Array.from({ length: 1_000 }, () => ({ [name]: 1 })) },
    );
    const { paths, truncated } = JSON.parse(report.diagnostic) as {
      paths: unknown[];
      truncated: boolean;
    };

    expect(truncated).toBe(true);
    expect(paths.length).toBeLessThanOrEqual(DIAGNOSTIC_LIMIT.entries);
    expect(Buffer.byteLength(report.diagnostic)).toBeLessThanOrEqual(
      DIAGNOSTIC_LIMIT.bytes,
    );
    expect(report.details['truncated']).toBe('More failures are not listed');
    expect(Object.keys(report.details).length).toBeLessThanOrEqual(
      DETAILS_LIMIT.entries + 1,
    );
    expect(
      Buffer.byteLength(JSON.stringify(report.details)),
    ).toBeLessThanOrEqual(DETAILS_LIMIT.bytes + 64);
  });

  it('stops reading the body once the reports are settled', () => {
    let read = 0;
    const list = Array.from({ length: 5_000 }, () =>
      Object.defineProperty({}, 'name', {
        enumerable: true,
        get: () => {
          read += 1;
          return 1;
        },
      }),
    );

    describeValidationFailure(
      Type.Array(Type.Object({ name: Type.String() })),
      list,
    );

    expect(read).toBeLessThan(1_000);
  });
});
