import { allowsGeneratedUserIdentity } from '@/catalog/operations/generated-user-identity';
import type { OperationDef } from '@/catalog/operations/operation-catalog';
import { isOperationId } from '@/catalog/operations/operation-id';
import {
  PUBLIC_ROUTES,
  type PublicRouteDef,
  type PublicRouteId,
} from '@/catalog/public-routes';
import { clientImpactForRoute } from '@/catalog/route-compatibility';
import type { ErrorCode } from '@/common/errors/error-code';
import type { HttpStatus } from '@/common/errors/error-registry';
import { isRecord } from '@/common/is-record';
import {
  WRITING_SESSION_CONFLICT_CODES,
  buildStatusErrorResponse,
  errorResponse,
} from '@/openapi/schemas/openapi-error-responses';

import {
  GENERATED_USER_IDENTITY_HEADER,
  idempotencyKeyParameter,
  routeIdempotencyExtensionsOf,
  routeIdentityScopeOf,
  routeReplayHeaderOf,
  userIdentityParameter,
} from './openapi-route-parameters';
import {
  NAMED_DOWNSTREAM_ERRORS,
  WRITE_PRECONDITION_STATUS,
  cacheControlHeadersOf,
  resolvedResponseSchema,
  routeAlternateSuccessResponsesOf,
  routeCacheControlHeadersOf,
  routeErrorResponsesOf,
  routeSchemaOf,
  routeSecurityOf,
  routeSuccessKeyOf,
  successEnvelopeSchema,
} from './openapi-route-responses';

export function operationToPathItem(
  operationId: string,
  operation: OperationDef,
  groupedErrors: ReadonlyMap<HttpStatus, readonly ErrorCode[]>,
): Record<string, unknown> {
  const pathParameters = [...operation.path.matchAll(/\{([^}]+)\}/g)].map(
    ([, name]) => {
      if (name === undefined) throw new Error('Invalid path parameter');
      const properties: unknown = operation.pathParamsSchema?.['properties'];
      const schema = isRecord(properties) ? properties[name] : undefined;
      if (schema === undefined) {
        throw new Error(`${operationId} path parameter ${name} has no schema`);
      }
      return { name, in: 'path', required: true, schema };
    },
  );
  const queryParameters = (() => {
    if (operation.method !== 'GET' || operation.querySchema === undefined) {
      return [];
    }
    const properties: unknown = operation.querySchema['properties'];
    if (!isRecord(properties)) {
      return [];
    }
    const required = new Set(
      Array.isArray(operation.querySchema['required'])
        ? operation.querySchema['required'].filter(
            (name): name is string => typeof name === 'string',
          )
        : [],
    );
    return Object.entries(properties).map(([name, schema]) => ({
      name,
      in: 'query',
      required: required.has(name),
      schema,
    }));
  })();
  const allowsGeneratedIdentity = allowsGeneratedUserIdentity(operationId);
  const identityScope: string = operation.identityScope;
  const parameters = [
    { $ref: '#/components/parameters/CorrelationId' },
    identityScope === 'user'
      ? userIdentityParameter(allowsGeneratedIdentity)
      : undefined,
    idempotencyKeyParameter(operation.idempotency),
    ...pathParameters,
    ...queryParameters,
  ].filter((parameter) => parameter !== undefined);

  const successHeaders = {
    ...cacheControlHeadersOf(operation.cacheControl),
    ...(allowsGeneratedIdentity ? GENERATED_USER_IDENTITY_HEADER : {}),
    ...(operation.idempotency !== 'none'
      ? {
          'Idempotent-Replay': {
            description:
              'Present with value true when the completed business result was replayed for this key.',
            schema: { type: 'string', enum: ['true'] },
          },
        }
      : {}),
  };
  const responses: Record<string, unknown> = {
    '200': {
      description: 'Success',
      ...(Object.keys(successHeaders).length === 0
        ? {}
        : { headers: successHeaders }),
      content: {
        'application/json': {
          schema: successEnvelopeSchema(
            resolvedResponseSchema(operationId, operation),
          ),
        },
      },
    },
  };

  for (const [status, codes] of groupedErrors) {
    if (status === 409 && operation.idempotency === 'none') {
      continue;
    }
    // No graded operation takes a write precondition (ADR-0132).
    if (status === WRITE_PRECONDITION_STATUS) {
      continue;
    }
    // A status reached only through another operation's named provider
    // failure is not this operation's to publish.
    if (
      codes.every(
        (code) =>
          NAMED_DOWNSTREAM_ERRORS.has(code) &&
          !(operation.namedDownstreamErrors ?? []).includes(code),
      )
    ) {
      continue;
    }
    responses[String(status)] =
      status === 409 &&
      operation.namedDownstreamErrors?.includes('WRITING_SESSION_CONFLICT') ===
        true
        ? buildStatusErrorResponse(409, [
            'IDEMPOTENCY_CONFLICT',
            ...WRITING_SESSION_CONFLICT_CODES,
          ])
        : { $ref: `#/components/responses/Error${status}` };
  }

  const retirement = operation.retiredAt;
  if (retirement !== undefined) {
    responses['410'] = errorResponse(
      'Retired: every request gets this answer. `details` names the successor or the client impact.',
      ['API_VERSION_RETIRED'],
    );
  }
  const description =
    retirement === undefined
      ? operation.openApi.description
      : `Retired on ${retirement.slice(0, 10)}. Every request answers \`410 API_VERSION_RETIRED\`. ${(isOperationId(operationId) ? clientImpactForRoute(operationId) : undefined) ?? ''}`.trimEnd();

  return {
    [operation.method.toLowerCase()]: {
      operationId,
      summary: operation.openApi.summary,
      ...(description === undefined ? {} : { description }),
      ...(retirement === undefined ? {} : { deprecated: true }),
      'x-required-scope': operation.requiredScope,
      'x-identity-scope': operation.identityScope,
      'x-idempotency': operation.idempotency,
      security: [{ ApiKeyAuth: [] }],
      parameters,
      ...(operation.method === 'POST'
        ? {
            requestBody: {
              required: true,
              content: {
                [operation.contentType]: { schema: operation.requestSchema },
              },
            },
          }
        : {}),
      responses,
      ...operation.openApi.extensions,
    },
  };
}

export function publicRouteToPathItem(
  routeId: PublicRouteId,
): Record<string, unknown> {
  const route: PublicRouteDef = PUBLIC_ROUTES[routeId];
  const metadata = route.openApi;
  if (metadata === undefined) {
    throw new Error(`${routeId} has no OpenAPI operation metadata`);
  }

  const allowsGeneratedIdentity = allowsGeneratedUserIdentity(routeId);
  const parameters = [
    ...(metadata.includeCorrelationId === false
      ? []
      : [{ $ref: '#/components/parameters/CorrelationId' }]),
    ...(route.idempotency === 'none'
      ? []
      : [idempotencyKeyParameter(route.idempotency)]),
    ...(route.publishedIdentityScope === 'user'
      ? [userIdentityParameter(allowsGeneratedIdentity)]
      : []),
    ...(metadata.parameters ?? []),
  ];
  const successHeaders = {
    ...routeCacheControlHeadersOf(routeId),
    ...(allowsGeneratedIdentity ? GENERATED_USER_IDENTITY_HEADER : {}),
    ...(metadata.etagHeaderDescription === undefined
      ? {}
      : {
          ETag: {
            description: metadata.etagHeaderDescription,
            schema: { type: 'string' },
          },
        }),
    ...(metadata.replayHeaderDescription === undefined
      ? {}
      : routeReplayHeaderOf(routeId, metadata.replayHeaderDescription).headers),
  };
  const responses: Record<string, unknown> = {
    [routeSuccessKeyOf(routeId)]: {
      description: metadata.successDescription,
      ...(Object.keys(successHeaders).length === 0
        ? {}
        : { headers: successHeaders }),
      ...(route.responseSchema === null
        ? {}
        : {
            content: {
              'application/json': {
                schema: routeSchemaOf(routeId, 'response'),
              },
            },
          }),
    },
    ...routeAlternateSuccessResponsesOf(routeId),
    ...routeErrorResponsesOf(routeId),
  };

  return {
    [route.method.toLowerCase()]: {
      operationId: routeId,
      summary: metadata.summary,
      ...(metadata.description === undefined
        ? {}
        : { description: metadata.description }),
      ...routeIdentityScopeOf(routeId),
      ...(route.requiredScope === undefined
        ? {}
        : { 'x-required-scope': route.requiredScope }),
      ...(route.acceptedScopes === undefined
        ? {}
        : {
            'x-accepted-scopes': [
              ...(route.requiredScope === undefined
                ? []
                : [route.requiredScope]),
              ...route.acceptedScopes,
            ],
          }),
      ...routeIdempotencyExtensionsOf(routeId),
      ...routeSecurityOf(routeId),
      parameters,
      ...(route.requestSchema === null
        ? {}
        : {
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: routeSchemaOf(routeId, 'request'),
                },
              },
            },
          }),
      responses,
      ...metadata.extensions,
    },
  };
}
