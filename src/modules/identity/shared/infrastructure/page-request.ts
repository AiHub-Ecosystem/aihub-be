/**
 * The page-request shape every keyset-paginated identity read validates
 * before it queries (ADR-0130): a positive integer limit and, when present,
 * a minted `(createdAt, id)` position. Repositories keep their own refusal;
 * this only settles admissibility, so a malformed page is judged identically
 * in every read.
 */
export interface PageAfterPosition {
  readonly createdAt: unknown;
  readonly id: unknown;
}

export function isValidPageRequest(
  limit: unknown,
  after: PageAfterPosition | undefined,
): boolean {
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0) {
    return false;
  }
  if (after === undefined) {
    return true;
  }
  return (
    after.createdAt instanceof Date &&
    !Number.isNaN(after.createdAt.getTime()) &&
    typeof after.id === 'string' &&
    after.id.trim().length > 0
  );
}
