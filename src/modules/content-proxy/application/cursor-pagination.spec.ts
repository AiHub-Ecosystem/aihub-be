import { decodeCursor, encodeCursor, parseLimit } from './cursor-pagination';

const SECOND_PAGE = 'eyJwYWdlIjoyLCJsaW1pdCI6MjB9';

describe('Practice Content cursors', () => {
  it('encodes a page and its limit in the published base64url format', () => {
    expect(encodeCursor({ page: 2, limit: 20 })).toBe(SECOND_PAGE);
  });

  it('starts at page one and reads a cursor bound to the requested limit', () => {
    expect(decodeCursor(undefined, 20)).toEqual({ page: 1 });
    expect(decodeCursor(encodeCursor({ page: 1, limit: 20 }), 20)).toEqual({
      page: 1,
    });
    expect(decodeCursor(SECOND_PAGE, 20)).toEqual({ page: 2 });
  });

  it('preserves the reason when refusing a cursor for another limit', () => {
    let error: unknown;
    try {
      decodeCursor(SECOND_PAGE, 50);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: 'INVALID_REQUEST',
      cause: 'Cursor cannot be reused with a different limit',
    });
  });

  it.each([
    'null',
    '[]',
    '{}',
    'false',
    '{"page":"2","limit":20}',
    '{"page":2,"limit":"20"}',
    '{"page":0,"limit":20}',
    '{"page":-1,"limit":20}',
    '{"page":1.5,"limit":20}',
    '{"page":2}',
    'not JSON',
  ])('refuses malformed cursor payload %s', (payload) => {
    const cursor = Buffer.from(payload).toString('base64url');
    let error: unknown;
    try {
      decodeCursor(cursor, 20);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: 'INVALID_REQUEST',
      message: 'Request failed validation',
      cause: 'Invalid cursor',
    });
  });
});

describe('Practice Content page limit', () => {
  it('uses the default and includes both ends of the allowed interval', () => {
    expect(parseLimit()).toBe(20);
    expect(parseLimit('1')).toBe(1);
    expect(parseLimit('200')).toBe(200);
  });

  it('honors an explicit default and maximum', () => {
    expect(parseLimit(undefined, 2, 3)).toBe(2);
    expect(parseLimit('3', 2, 3)).toBe(3);
    expect(() => parseLimit('4', 2, 3)).toThrow('Request failed validation');
  });

  it.each(['', '0', '-1', '1.5', '201', 'NaN', 'Infinity', 'not-a-number'])(
    'refuses the invalid limit %p',
    (value) => {
      let error: unknown;
      try {
        parseLimit(value);
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({
        code: 'INVALID_REQUEST',
        message: 'Request failed validation',
        cause: 'limit must be an integer between 1 and 200',
      });
    },
  );

  it('refuses an unsafe integer even with a larger configured maximum', () => {
    expect(() => parseLimit('9007199254740992', 20, Number.MAX_VALUE)).toThrow(
      'Request failed validation',
    );
  });
});
