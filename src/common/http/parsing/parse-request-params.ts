import { invalidRequest } from '@/common/errors/invalid-request';
import type { Static, TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

/**
 * Path parameters (#2414): the same strict schema check as the body and query
 * parsers, so a route's params contract is validated where it is declared.
 */
export function parseRequestParams<S extends TSchema>(
  schema: S,
  params: unknown,
): Static<S> {
  const candidate = params === undefined ? {} : params;
  if (!Value.Check(schema, candidate)) {
    throw invalidRequest();
  }
  return candidate;
}
