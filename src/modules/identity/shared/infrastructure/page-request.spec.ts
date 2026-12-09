import { isValidPageRequest } from './page-request';

describe('isValidPageRequest', () => {
  it.each([0, -1, 1.5, Number.NaN, '10', undefined, null])(
    'refuses limit %j',
    (limit) => {
      expect(isValidPageRequest(limit, undefined)).toBe(false);
    },
  );

  it.each([1, 100, 500])('accepts limit %j without a position', (limit) => {
    expect(isValidPageRequest(limit, undefined)).toBe(true);
  });

  it('accepts a minted position', () => {
    expect(
      isValidPageRequest(10, {
        createdAt: new Date('2026-09-24T12:00:00.000Z'),
        id: 'ak_01',
      }),
    ).toBe(true);
  });

  it.each([
    { createdAt: '2026-09-24T12:00:00.000Z', id: 'ak_01' },
    { createdAt: new Date(Number.NaN), id: 'ak_01' },
    { createdAt: new Date('2026-09-24T12:00:00.000Z'), id: '' },
    { createdAt: new Date('2026-09-24T12:00:00.000Z'), id: '   ' },
    { createdAt: new Date('2026-09-24T12:00:00.000Z'), id: 42 },
  ])('refuses malformed position %j', (after) => {
    expect(isValidPageRequest(10, after)).toBe(false);
  });
});
