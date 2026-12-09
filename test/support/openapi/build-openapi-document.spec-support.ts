import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { OPERATION_IDS } from '@/catalog/operations/operation-id';
import { PUBLIC_ROUTES, type PublicRouteDef } from '@/catalog/public-routes';
import { isRecord } from '@/common/is-record';
import { buildOpenApiDocument } from '@/openapi/document/build-openapi-document';
import { toOpenApiPath } from '@/openapi/shared/openapi-path';
import { publicApiMajorV1 } from '../catalog/public-api-major-v1';

export interface OpenApiResponse {
  readonly headers?: Record<string, { readonly schema?: unknown }>;
}

export interface OpenApiOperation {
  readonly operationId: string;
  readonly parameters: readonly Record<string, unknown>[];
  readonly requestBody?: {
    readonly required?: boolean;
    readonly content: Record<string, { readonly schema: unknown }>;
  };
  readonly responses: Record<string, OpenApiResponse | undefined>;
  readonly description?: string;
  readonly security?: readonly Record<string, readonly string[]>[];
  // Optional because the sandbox mint route carries no scope: it is not a
  // catalogued operation and has nothing to authorize against.
  readonly 'x-required-scope'?: string;
  readonly 'x-accepted-scopes'?: readonly string[];
  readonly 'x-identity-scope': string;
  readonly 'x-idempotency'?: string;
}

export interface OpenApiPathItem {
  readonly get?: OpenApiOperation;
  readonly head?: OpenApiOperation;
  readonly put?: OpenApiOperation;
  readonly post?: OpenApiOperation;
  readonly patch?: OpenApiOperation;
  readonly delete?: OpenApiOperation;
}

export interface OpenApiDocument {
  readonly openapi: string;
  readonly info: { readonly title: string; readonly version: string };
  readonly servers: readonly {
    readonly url: string;
    readonly description: string;
  }[];
  readonly security: readonly Record<string, readonly string[]>[];
  readonly components: {
    readonly securitySchemes: Record<string, unknown>;
    readonly parameters: Record<string, unknown>;
    readonly schemas: Record<string, unknown>;
    readonly responses: Record<string, unknown>;
  };
  readonly paths: Record<string, OpenApiPathItem>;
}

export const OPENAPI_METHODS = new Set([
  'delete',
  'get',
  'head',
  'options',
  'patch',
  'post',
  'put',
  'trace',
]);

export function requestProperty(
  operation: OpenApiOperation | undefined,
  property: string,
): Record<string, unknown> | undefined {
  const schema = operation?.requestBody?.content['application/json']?.schema;
  if (!isRecord(schema) || !isRecord(schema['properties'])) {
    return undefined;
  }
  const value = schema['properties'][property];
  return isRecord(value) ? value : undefined;
}

export const SANDBOX_MINT_PATH = '/v1/sandbox/assertions';
export const SPEAKING_QUESTIONS_PATH = '/v1/ielts/speaking/questions';
export const SANDBOX_MINT_OPERATION_ID = 'sandbox.assertions.mint';
export const ORGANIZATION_ITEM_PATH = '/v1/organizations/{organization_id}';
export const ORGANIZATION_ROSTER_OPERATION_ID = 'organizations.me.members.list';
export const ORGANIZATION_ROSTER_PATH = toOpenApiPath(
  PUBLIC_ROUTES[ORGANIZATION_ROSTER_OPERATION_ID].path,
);
export const ORGANIZATION_MEMBERSHIP_LIST_PATH = toOpenApiPath(
  PUBLIC_ROUTES['organizations.members.list'].path,
);
export const ORGANIZATION_MEMBERSHIP_LIST_OPERATION_ID =
  'organizations.members.list';
export const ORGANIZATION_INVITATION_PATH =
  '/v1/organizations/{organization_id}/invitations';
export const ORGANIZATION_INVITATION_ITEM_PATH =
  '/v1/organizations/{organization_id}/invitations/{invitation_id}';
export const ORGANIZATION_INVITATION_OPERATION_ID =
  'organizations.invitations.create';
export const ORGANIZATION_INVITATION_LIST_OPERATION_ID =
  'organizations.invitations.list';
export const ORGANIZATION_INVITATION_REVOKE_OPERATION_ID =
  'organizations.invitations.revoke';
export const ORGANIZATION_INVITATION_ACCEPT_PATH =
  '/v1/organizations/invitations/accept';
export const ORGANIZATION_INVITATION_ACCEPT_OPERATION_ID =
  'organizations.invitations.accept';
export const ORGANIZATION_MEMBER_PATH =
  '/v1/organizations/{organization_id}/members/{username}';
export const ORGANIZATION_MEMBER_TRANSFER_PATH =
  '/v1/organizations/{organization_id}/members/{username}/transfer';
export const ORGANIZATION_API_KEY_PATH =
  '/v1/organizations/{organization_id}/api-keys';
export const ORGANIZATION_API_KEY_OPERATION_ID = 'organizations.apiKeys.create';
export const ORGANIZATION_API_KEY_LIST_OPERATION_ID =
  'organizations.apiKeys.list';
export const ORGANIZATION_API_KEY_ITEM_PATH =
  '/v1/organizations/{organization_id}/api-keys/{api_key_id}';
export const ORGANIZATION_API_KEY_REVOKE_OPERATION_ID =
  'organizations.apiKeys.revoke';
export const ORGANIZATION_API_KEY_ROTATE_PATH =
  '/v1/organizations/{organization_id}/api-keys/{api_key_id}/rotate';
export const ORGANIZATION_IDENTITY_CONFIG_PATH =
  '/v1/organizations/{organization_id}/identity-config';
export const ORGANIZATION_API_KEY_ROTATE_OPERATION_ID =
  'organizations.apiKeys.rotate';
export const ORGANIZATION_AUDIT_EVENT_PATH =
  '/v1/organizations/{organization_id}/audit-events';
export const ORGANIZATION_AUDIT_EVENT_OPERATION_ID =
  'organizations.auditEvents.list';
export const ORGANIZATION_MEMBER_CHANGE_ROLE_OPERATION_ID =
  'organizations.members.change_role';
export const ORGANIZATION_MEMBER_DISABLE_OPERATION_ID =
  'organizations.members.disable';
export const ORGANIZATION_MEMBER_TRANSFER_OPERATION_ID =
  'organizations.members.transfer';

export function build(): OpenApiDocument {
  return buildOpenApiDocument(publicApiMajorV1()) as OpenApiDocument;
}

// `build()` is the /v1 document, so the catalog-wide assertions below walk the
// operations that belong to it; the /v2 operations have their own test.
export const V1_OPERATION_IDS = OPERATION_IDS.filter((operationId) =>
  OPERATION_CATALOG[operationId].path.startsWith('/v1/'),
);
export const V2_OPERATION_IDS = OPERATION_IDS.filter((operationId) =>
  OPERATION_CATALOG[operationId].path.startsWith('/v2/'),
);
// The same split for the registry: a /v2 route is checked against the /v2 document.
export const V1_PUBLIC_ROUTES = Object.fromEntries(
  Object.entries(PUBLIC_ROUTES).filter(([, route]) =>
    route.path.startsWith('/v1/'),
  ),
) as Record<string, PublicRouteDef>;
export const V2_PUBLIC_ROUTES = Object.entries(PUBLIC_ROUTES).filter(
  ([, route]) => route.path.startsWith('/v2/'),
) as [string, PublicRouteDef][];
