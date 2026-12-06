import { invalidDeclaredUserId, isEndUserId } from './end-user-id';

describe('End-User ID', () => {
  it.each([
    '!',
    '~',
    'Mixed_Case-123',
    'learner@example.test',
    'a'.repeat(256),
  ])('accepts the visible ASCII identifier %p', (value) => {
    expect(isEndUserId(value)).toBe(true);
  });

  it.each(
    [
      undefined,
      null,
      42,
      {},
      [],
      '',
      'a'.repeat(257),
      'two words',
      ' padded',
      'padded ',
      'line\nbreak',
      'tab\tvalue',
      '\u0000',
      '\u0020',
      '\u007f',
      '\u0080',
      'élève',
    ].map((value) => ({ value })),
  )('refuses the invalid identifier %p', ({ value }) => {
    expect(isEndUserId(value)).toBe(false);
  });

  it('publishes the non-retryable declared-identity refusal', () => {
    expect(invalidDeclaredUserId()).toMatchObject({
      code: 'INVALID_USER_IDENTITY',
      httpStatus: 401,
      message:
        'User identity must be 1-256 visible ASCII characters with no spaces',
      retryable: false,
    });
  });
});
