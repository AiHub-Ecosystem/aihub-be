import { invalidRequest } from '@/common/errors/invalid-request';
import type { StaticDecode, TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { FastifyRequest } from 'fastify';

import { containsUnstorableText } from './unstorable-text';
import { describeValidationFailure } from './validation-failure-report';

/**
 * Whether the caller proved an identity, which decides if a rejection may name
 * the failing field back to it.
 */
export function callerIsAuthenticated(request?: FastifyRequest): boolean {
  return (
    request?.aihubAuth !== undefined || request?.aihubIdentity !== undefined
  );
}

export function parseRequestBody<S extends TSchema>(
  schema: S,
  body: unknown,
  request?: FastifyRequest,
): StaticDecode<S> {
  const candidate = body === undefined ? {} : body;

  const authenticated = callerIsAuthenticated(request);

  if (!Value.Check(schema, candidate) || containsUnstorableText(candidate)) {
    const failure = describeValidationFailure(schema, candidate);
    throw invalidRequest(
      undefined,
      authenticated ? failure.details : undefined,
      failure.diagnostic,
    );
  }
  try {
    return Value.Parse(schema, candidate);
  } catch (error) {
    throw invalidRequest(error);
  }
}
