import { type TSchema, Type } from '@sinclair/typebox';

import type { CacheControlPolicy } from '@/catalog/operations/openapi-operation-metadata';
import {
  OPERATION_CATALOG,
  type OperationDef,
} from '@/catalog/operations/operation-catalog';
import {
  PUBLIC_ROUTES,
  type PublicRouteDef,
  type PublicRouteId,
} from '@/catalog/public-routes';
import type { ErrorCode } from '@/common/errors/error-code';
import type { HttpStatus } from '@/common/errors/error-registry';
import { routeSpecificErrorResponse } from '@/openapi/schemas/openapi-error-responses';

import { toOpenApiPath } from './openapi-path';

/**
 * Reads a route's declared data out of the Public API Route registry. A missing
 * schema is a registry error, not a document error: a bodyless route that asks
 * for a schema means the entry and the path item disagree about what it accepts.
 */
export function routeSchemaOf(
  routeId: PublicRouteId,
  kind: 'request' | 'response',
): TSchema {
  const schema = PUBLIC_ROUTES[routeId][`${kind}Schema`];
  if (schema === null) {
    throw new Error(
      `${routeId} declares no ${kind} schema, but its path item published one`,
    );
  }
  return schema;
}

export function routePathOf(routeId: PublicRouteId): string {
  return toOpenApiPath(PUBLIC_ROUTES[routeId].path);
}

export function routeSuccessKeyOf(routeId: PublicRouteId): string {
  return String(PUBLIC_ROUTES[routeId].successStatus);
}

/** The responses for the route's declared alternate success statuses. */
export function routeAlternateSuccessResponsesOf(
  routeId: PublicRouteId,
): Record<string, unknown> {
  const route: PublicRouteDef = PUBLIC_ROUTES[routeId];
  const headers = routeCacheControlHeadersOf(routeId);
  return Object.fromEntries(
    (route.alternateSuccesses ?? []).map((alternate) => [
      String(alternate.status),
      {
        description: alternate.description,
        ...(Object.keys(headers).length === 0 ? {} : { headers }),
        ...(alternate.responseSchema === null
          ? {}
          : {
              content: {
                'application/json': { schema: alternate.responseSchema },
              },
            }),
      },
    ]),
  );
}

export function cacheControlHeadersOf(
  policy: CacheControlPolicy | undefined,
): Record<string, unknown> {
  if (policy === undefined) return {};
  return {
    'Cache-Control': {
      ...(policy.description === undefined
        ? {}
        : { description: policy.description }),
      schema: { type: 'string', enum: [policy.value] },
    },
  };
}

export function routeCacheControlHeadersOf(
  routeId: PublicRouteId,
): Record<string, unknown> {
  const route: PublicRouteDef = PUBLIC_ROUTES[routeId];
  return cacheControlHeadersOf(route.cacheControl);
}

export function routeSecurityOf(
  routeId: PublicRouteId,
): Record<string, unknown> {
  switch (PUBLIC_ROUTES[routeId].callerAuth) {
    case 'bearer':
      return { security: [{ BearerAuth: [] }] };
    case 'api-key':
      return { security: [{ ApiKeyAuth: [] }] };
    case 'refresh-cookie':
      return { security: [{ RefreshCookie: [] }] };
    case 'bff-client-secret':
      return { security: [{ BffClientSecret: [] }] };
    case 'bff-api-key':
      return { security: [{ ApiKeyAuth: [], BffClientSecret: [] }] };
    case 'bff-dpop':
      return { security: [{ BffClientSecret: [], DpopAuth: [] }] };
    case 'none':
      return { security: [] };
  }
}

/**
 * Authentication lockouts and IELTS content limits include the wait. The
 * gateway's per-operation API-key limit is a different refusal without a hint.
 */
const CLIENT_ADDRESS_RATE_LIMITED_ROUTES: ReadonlySet<PublicRouteId> = new Set([
  'writing.v2.task1.templates',
  'writing.v2.task2.templates',
  'speaking.v2.library',
  'listening.v2.tests',
  'reading.v2.tests',
]);

function carriesRetryAfterHeader(routeId: PublicRouteId): boolean {
  return (
    routeId.startsWith('auth.') ||
    CLIENT_ADDRESS_RATE_LIMITED_ROUTES.has(routeId)
  );
}

/**
 * Statuses a derived route never answers: an idempotency conflict needs an
 * idempotent route, and a failed write precondition needs a conditional write,
 * which only the identity configuration `PUT` offers (ADR-0132).
 */
export const WRITE_PRECONDITION_STATUS: HttpStatus = 412;

const STATUSES_OF_NAMED_ROUTES_ONLY: ReadonlySet<HttpStatus> = new Set([
  409,
  WRITE_PRECONDITION_STATUS,
]);

export function routeErrorResponsesOf(
  routeId: PublicRouteId,
  groupedErrors?: ReadonlyMap<HttpStatus, readonly ErrorCode[]>,
): Record<string, unknown> {
  const { errorStatuses, errorResponses, errorCodes } = PUBLIC_ROUTES[
    routeId
  ] as PublicRouteDef;

  if (errorStatuses === 'all-except-idempotency-conflict') {
    if (groupedErrors === undefined) {
      throw new Error(
        `${routeId} derives its error statuses and needs the error registry`,
      );
    }
    return Object.fromEntries(
      [...groupedErrors]
        .filter(
          ([status, codes]) =>
            !STATUSES_OF_NAMED_ROUTES_ONLY.has(status) &&
            !codes.every((code) => NAMED_DOWNSTREAM_ERRORS.has(code)),
        )
        .map(([status]) => [
          String(status),
          { $ref: `#/components/responses/Error${status}` },
        ]),
    );
  }

  return Object.fromEntries(
    errorStatuses.map((status) => {
      const response = errorResponses?.[status];
      if (response === undefined) {
        const specific = routeSpecificErrorResponse(status, errorCodes);
        if (specific !== undefined) return [String(status), specific];
      }
      return [
        String(status),
        response === undefined
          ? {
              $ref:
                status === 429 && carriesRetryAfterHeader(routeId)
                  ? routeId.startsWith('auth.')
                    ? '#/components/responses/AuthRateLimited'
                    : '#/components/responses/ClientAddressRateLimited'
                  : `#/components/responses/Error${status}`,
            }
          : {
              description: response.description,
              content: { 'application/json': { schema: response.schema } },
            },
      ];
    }),
  );
}

export const NAMED_DOWNSTREAM_ERRORS: ReadonlySet<ErrorCode> = new Set(
  Object.values(OPERATION_CATALOG).flatMap(
    (operation: OperationDef) => operation.namedDownstreamErrors ?? [],
  ),
);

/**
 * Mirrors the public success envelope built by
 * `src/common/http/success-envelope.ts` field for field — `correlation_id`
 * is genuinely optional there (only present when the client sent
 * `X-Correlation-Id`), not merely undocumented.
 */
export function successEnvelopeSchema(dataSchema: TSchema): TSchema {
  return Type.Object(
    {
      data: dataSchema,
      meta: Type.Object(
        {
          request_id: Type.String({
            pattern: '^req_[0-9A-HJKMNP-TV-Z]{26}$',
          }),
          correlation_id: Type.Optional(Type.String()),
          service: Type.String(),
          operation: Type.String(),
          timing: Type.Object(
            {
              downstream_ms: Type.Integer({ minimum: 0 }),
              gateway_overhead_ms: Type.Integer({ minimum: 0 }),
              total_ms: Type.Integer({ minimum: 0 }),
            },
            { additionalProperties: false },
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  );
}

export function resolvedResponseSchema(
  operationId: string,
  operation: OperationDef,
): TSchema {
  if (operation.responseContract === 'unresolved') {
    // Fails loudly rather than silently embedding the string 'unresolved'
    // as though it were a schema — a broken document is worse than no
    // document, and this is exactly the drift #2 exists to prevent.
    throw new Error(
      `${operationId} has no resolved response contract; cannot generate its OpenAPI schema`,
    );
  }

  return operation.responseContract;
}
