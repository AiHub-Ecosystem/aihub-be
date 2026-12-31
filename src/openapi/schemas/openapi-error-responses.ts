import { type TSchema, Type } from '@sinclair/typebox';

import { ERROR_CODES, type ErrorCode } from '@/common/errors/error-code';
import {
  type HttpStatus,
  httpStatusForErrorCode,
} from '@/common/errors/error-registry';

export const WRITING_SESSION_CONFLICT_CODES: readonly ErrorCode[] = [
  'WRITING_SESSION_CONFLICT',
  'WRITING_GENERATION_IN_PROGRESS',
  'WRITING_SESSION_RESTART_REQUIRED',
];

/** Group shared codes by status. Writing session conflicts are route-specific. */
export function errorsByStatus(): ReadonlyMap<
  HttpStatus,
  readonly ErrorCode[]
> {
  const grouped = new Map<HttpStatus, ErrorCode[]>();
  for (const code of ERROR_CODES) {
    // Retired majors have no document. The Auth conflicts have route-specific responses.
    if (
      code === 'API_VERSION_RETIRED' ||
      code === 'AUTH_RECOVERY_CODES_STALE' ||
      code === 'AUTH_RECOVERY_CODES_ALREADY_REGENERATED' ||
      code === 'AUTH_MFA_UNAVAILABLE' ||
      code === 'AUTH_ACCOUNT_CLOSURE_SOLE_OWNER'
    )
      continue;
    if (WRITING_SESSION_CONFLICT_CODES.includes(code)) continue;
    const status = httpStatusForErrorCode(code);
    const codes = grouped.get(status);
    if (codes === undefined) grouped.set(status, [code]);
    else codes.push(code);
  }
  return new Map(
    [...grouped.entries()].sort(([left], [right]) => left - right),
  );
}

export function errorResponseSchema(codes: readonly ErrorCode[]): TSchema {
  return Type.Object(
    {
      error: Type.Object(
        {
          code: Type.String({ 'x-extensible-enum': [...codes] }),
          message: Type.String(),
          request_id: Type.String(),
          retryable: Type.Boolean(),
          retry_after_ms: Type.Optional(Type.Integer({ minimum: 0 })),
          details: Type.Optional(
            Type.Object({}, { additionalProperties: true }),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  );
}

/** One documented error response: its description and the codes it can carry. */
export function errorResponse(
  description: string,
  codes: readonly ErrorCode[],
): Record<string, unknown> {
  return {
    description,
    content: { 'application/json': { schema: errorResponseSchema(codes) } },
  };
}

/** Statuses whose errors can carry `retry_after_ms`, and so `Retry-After`. */
const RETRY_HINT_STATUSES: ReadonlySet<HttpStatus> = new Set([409, 429, 503]);

export const RETRY_AFTER_HEADER = {
  description:
    'Present whenever the error includes retry_after_ms: the same wait in whole seconds, rounded up.',
  schema: { type: 'string', pattern: '^[0-9]+$' },
};

/** The per-key limit, in draft-ietf-httpapi-ratelimit-headers-11 syntax. */
const RATE_LIMIT_HEADERS = {
  'RateLimit-Policy': {
    description:
      'Advisory. The per-minute limit of the API key, for example `"per-key";q=600;w=60`. Present on routes the per-key limit applies to.',
    schema: { type: 'string' },
  },
  RateLimit: {
    description:
      'Advisory. What the API key has left of its current window and the whole seconds until it resets, for example `"per-key";r=0;t=13`.',
    schema: { type: 'string' },
  },
};

export function buildStatusErrorResponse(
  status: HttpStatus,
  codes: readonly ErrorCode[],
): Record<string, unknown> {
  return {
    description: codes.join(' | '),
    ...(RETRY_HINT_STATUSES.has(status)
      ? {
          headers: {
            'Retry-After': RETRY_AFTER_HEADER,
            ...(status === 429 ? RATE_LIMIT_HEADERS : {}),
          },
        }
      : {}),
    content: {
      'application/json': { schema: errorResponseSchema(codes) },
    },
  };
}

export function routeSpecificErrorResponse(
  status: HttpStatus,
  routeCodes: readonly ErrorCode[] = [],
): Record<string, unknown> | undefined {
  const codes = routeCodes.filter(
    (code) => httpStatusForErrorCode(code) === status,
  );
  return codes.length === 0
    ? undefined
    : buildStatusErrorResponse(status, [
        ...(errorsByStatus().get(status) ?? []),
        ...codes,
      ]);
}

export function buildErrorResponses(
  groupedErrors: ReadonlyMap<HttpStatus, readonly ErrorCode[]>,
  includeClientAddressRateLimited = false,
): Record<string, unknown> {
  const responses: Record<string, unknown> = {};
  for (const [status, codes] of groupedErrors) {
    responses[`Error${status}`] = buildStatusErrorResponse(status, codes);
  }
  responses['AuthRateLimited'] = {
    description:
      'An authentication rate budget is exhausted. The refusal is the same one on every authentication route, so the response always carries the wait in `retry_after_ms` and, whenever a wait is known, in the `Retry-After` header.',
    headers: {
      'Retry-After': {
        description:
          'Whole seconds to wait before retrying, rounded up from the longest exhausted window.',
        schema: { type: 'string', pattern: '^[0-9]+$' },
      },
    },
    content: {
      'application/json': {
        schema: errorResponseSchema(['RATE_LIMITED']),
      },
    },
  };
  if (includeClientAddressRateLimited) {
    responses['ClientAddressRateLimited'] = {
      description:
        'The shared per-address content request budget is exhausted. Wait for the remaining window shown in `retry_after_ms` and `Retry-After` before trying again.',
      headers: { 'Retry-After': RETRY_AFTER_HEADER },
      content: {
        'application/json': {
          schema: errorResponseSchema(['RATE_LIMITED']),
        },
      },
    };
  }
  return responses;
}
