import { parseRequestQuery } from '@/common/http/parsing/parse-request-query';
import {
  type ListOrganizationApiKeysQuery,
  ListOrganizationApiKeysQuerySchema,
} from '@/contracts/organization/api-key';
import {
  DEFAULT_COLLECTION_PAGE_SIZE,
  MAX_COLLECTION_PAGE_SIZE,
} from '@/contracts/organization/pagination';
import { encodeCursor } from '@/modules/identity/shared/presentation/pagination/cursor-codec';
import {
  isApiKeyCursorPosition,
  parseOrganizationApiKeyQuery,
} from './organization-api-key-query';

const ORGANIZATION_ID = 'org_acme';
const OTHER_ORGANIZATION_ID = 'org_other';
const MINTED_AT = '2026-09-24T12:00:00.000Z';
const KEY_ID = 'ak_01J00000000000000000000002';

function cursorFor(
  createdAt: string,
  id: string,
  organizationId: string = ORGANIZATION_ID,
): string {
  return encodeCursor({ createdAt, id }, { organizationId });
}

function parseRefusal(query: ListOrganizationApiKeysQuery): unknown {
  try {
    parseOrganizationApiKeyQuery(query, ORGANIZATION_ID);
  } catch (error) {
    return error;
  }
  throw new Error('expected parseOrganizationApiKeyQuery to refuse');
}

describe('parseOrganizationApiKeyQuery', () => {
  it('defaults limit when limit is omitted', () => {
    const result = parseOrganizationApiKeyQuery({}, ORGANIZATION_ID);

    expect(result.limit).toBe(DEFAULT_COLLECTION_PAGE_SIZE);
    expect(result.after).toBeUndefined();
  });

  it.each([
    ['25', 25],
    [String(MAX_COLLECTION_PAGE_SIZE), MAX_COLLECTION_PAGE_SIZE],
  ])('accepts limit %s', (limit, expected) => {
    expect(parseOrganizationApiKeyQuery({ limit }, ORGANIZATION_ID).limit).toBe(
      expected,
    );
  });

  it.each([
    ['0', `Limit must be between 1 and ${MAX_COLLECTION_PAGE_SIZE}`],
    [
      String(MAX_COLLECTION_PAGE_SIZE + 1),
      `Limit must be between 1 and ${MAX_COLLECTION_PAGE_SIZE}`,
    ],
    ['abc', 'Limit must be an integer string'],
  ])('refuses limit %s', (limit, message) => {
    expect(parseRefusal({ limit })).toMatchObject({
      httpStatus: 400,
      code: 'INVALID_REQUEST',
      details: { limit: message },
    });
  });

  it('decodes a valid cursor bound to the organization', () => {
    const result = parseOrganizationApiKeyQuery(
      { cursor: cursorFor(MINTED_AT, KEY_ID) },
      ORGANIZATION_ID,
    );

    expect(result.after).toEqual({
      createdAt: new Date(MINTED_AT),
      id: KEY_ID,
    });
  });

  it('refuses an empty cursor', () => {
    expect(parseRefusal({ cursor: '   ' })).toMatchObject({
      httpStatus: 400,
      code: 'INVALID_REQUEST',
      details: { cursor: 'Cursor must be a non-empty string' },
    });
  });

  it('refuses a cursor issued for another organization', () => {
    expect(
      parseRefusal({
        cursor: cursorFor(MINTED_AT, KEY_ID, OTHER_ORGANIZATION_ID),
      }),
    ).toMatchObject({
      httpStatus: 400,
      code: 'INVALID_REQUEST',
      details: { cursor: 'Cursor does not match the requested scope' },
    });
  });

  it.each(['2020', '2026-09-24', '2026-09-24T12:00:00Z', 'not-a-date'])(
    'refuses a signed cursor whose createdAt "%s" is not a minted timestamp',
    (createdAt) => {
      expect(
        parseRefusal({ cursor: cursorFor(createdAt, KEY_ID) }),
      ).toMatchObject({
        httpStatus: 400,
        code: 'INVALID_REQUEST',
        details: { cursor: 'Cursor position is invalid' },
      });
    },
  );

  it.each([{ limit: ['1', '2'] }, { cursor: ['a', 'b'] }])(
    'rejects a repeated query key %j',
    (query) => {
      let thrown: unknown;
      try {
        parseRequestQuery(ListOrganizationApiKeysQuerySchema, query);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toMatchObject({
        httpStatus: 400,
        code: 'INVALID_REQUEST',
      });
    },
  );

  it('validates cursor position shape correctly', () => {
    expect(isApiKeyCursorPosition(null)).toBe(false);
    expect(isApiKeyCursorPosition({})).toBe(false);
    expect(
      isApiKeyCursorPosition({ createdAt: 'not-a-date', id: 'ak_01' }),
    ).toBe(false);
    expect(isApiKeyCursorPosition({ createdAt: MINTED_AT, id: '' })).toBe(
      false,
    );
    expect(isApiKeyCursorPosition({ createdAt: MINTED_AT, id: 'ak_01' })).toBe(
      true,
    );
  });
});
