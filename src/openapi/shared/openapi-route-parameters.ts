import type { IdempotencyMode } from '@/catalog/operations/operation-catalog';
import { PUBLIC_ROUTES, type PublicRouteId } from '@/catalog/public-routes';

/**
 * `x-idempotency` and the `Idempotent-Replay` header appear only where the
 * registry declares an idempotency mode, so a mode change in one place cannot
 * leave a stale extension behind in the document.
 */
export function routeIdempotencyExtensionsOf(
  routeId: PublicRouteId,
): Record<string, unknown> {
  const { idempotency } = PUBLIC_ROUTES[routeId];
  return idempotency === 'none' ? {} : { 'x-idempotency': idempotency };
}

/**
 * The published `x-identity-scope` extension, or nothing when the document
 * omits it. The value is the one the registry records as a fact about the
 * document, not a claim about what the route resolves.
 */
export function routeIdentityScopeOf(
  routeId: PublicRouteId,
): Record<string, unknown> {
  const scope = PUBLIC_ROUTES[routeId].publishedIdentityScope;
  return scope === null ? {} : { 'x-identity-scope': scope };
}

export function routeReplayHeaderOf(
  routeId: PublicRouteId,
  description: string,
): { readonly headers?: Readonly<Record<string, unknown>> } {
  if (PUBLIC_ROUTES[routeId].idempotency === 'none') {
    return {};
  }
  return {
    headers: {
      'Idempotent-Replay': {
        description,
        schema: { type: 'string', enum: ['true'] },
      },
    },
  };
}

export function idempotencyKeyParameter(
  mode: IdempotencyMode,
): Record<string, unknown> {
  return {
    name: 'Idempotency-Key',
    in: 'header',
    required: mode === 'required',
    schema: { type: 'string', minLength: 1, maxLength: 255 },
    description:
      mode === 'required'
        ? 'Required. Trimmed and limited to 1–255 UTF-8 bytes. Scoped to (organization, operation, key); replays the stored result for a repeat call.'
        : mode === 'optional'
          ? 'Optional. When supplied, the key replays the completed result for a repeat call.'
          : 'Ignored. This operation never stores or replays an idempotency record.',
  };
}

export const CORRELATION_ID_PARAMETER = {
  name: 'X-Correlation-Id',
  in: 'header',
  required: false,
  schema: { type: 'string' },
  description:
    "Client-supplied trace id, echoed back in `meta.correlation_id`. Never used as the request's own identity — that is always AIHUB-generated as `meta.request_id`.",
};

export const USER_IDENTITY_PARAMETER = {
  name: 'X-User-Identity',
  in: 'header',
  required: true,
  schema: { type: 'string', minLength: 1 },
  description:
    'Identifies the end user on user-scoped operations. For an Organization with an active identity configuration it must be a Signed User Assertion; otherwise it is a Declared User ID: 1-256 visible ASCII characters with no spaces, compared exactly as sent.',
};

export const OPTIONAL_USER_IDENTITY_PARAMETER = {
  ...USER_IDENTITY_PARAMETER,
  required: false,
  description: `${USER_IDENTITY_PARAMETER.description} When starting a supported flow in Production for an Organization without an active identity configuration, omit this header to let AIHUB assign an End-User ID. The response returns that ID in the same header. Sandbox and signed mode require the request header.`,
};

export const GENERATED_USER_IDENTITY_HEADER = {
  'X-User-Identity': {
    description:
      'Present when AIHUB generated an End-User ID. Reuse this value in X-User-Identity for later steps in the same flow.',
    schema: { type: 'string' },
  },
};

export function userIdentityParameter(allowsGeneratedIdentity: boolean): {
  $ref: string;
} {
  return {
    $ref: allowsGeneratedIdentity
      ? '#/components/parameters/OptionalUserIdentity'
      : '#/components/parameters/UserIdentity',
  };
}
