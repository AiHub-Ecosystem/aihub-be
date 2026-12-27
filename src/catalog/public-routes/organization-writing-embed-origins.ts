import {
  AddWritingEmbedOriginRequestSchema,
  ListWritingEmbedOriginsResponseSchema,
  WritingEmbedOriginResponseSchema,
} from '@/contracts/organization/writing-embed-origin';

const ORGANIZATION_ID = {
  name: 'organization_id',
  in: 'path',
  required: true,
  description: 'The Organization whose Writing iframe origins are managed.',
  schema: { $ref: '#/components/schemas/OrganizationId' },
} as const;

export const ORGANIZATION_WRITING_EMBED_ORIGIN_PUBLIC_ROUTES = {
  'organizations.writingEmbedOrigins.list': {
    openApi: {
      summary: 'List organization Writing iframe origins',
      description:
        'Active owners and admins of an active Organization can read both environment configurations. Members, disabled memberships, non-members, and callers for a suspended Organization receive the same safe denial.',
      parameters: [ORGANIZATION_ID],
      successDescription:
        'Production and Sandbox origin configurations in that order.',
    },
    method: 'GET',
    path: '/v1/organizations/:organizationId/writing-embed-origins',
    callerAuth: 'bearer',
    organizationResolution: 'path',
    successStatus: 200,
    publishedIdentityScope: 'organization',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: ListWritingEmbedOriginsResponseSchema,
    errorStatuses: [401, 403, 429, 500, 503],
  },
  'organizations.writingEmbedOrigins.add': {
    openApi: {
      summary: 'Add a Writing iframe origin',
      description:
        'Active owners and admins of an active Organization can add an exact HTTPS origin with a lowercase ASCII DNS host or plain IPv4 host to one environment, or a localhost HTTP origin in Sandbox. Wildcards, IPv6, and directive separators are refused. An origin already present succeeds without changing the configuration or recording an audit event.',
      parameters: [ORGANIZATION_ID],
      successDescription: 'The saved environment configuration.',
    },
    method: 'POST',
    path: '/v1/organizations/:organizationId/writing-embed-origins',
    callerAuth: 'bearer',
    organizationResolution: 'path',
    successStatus: 200,
    publishedIdentityScope: 'organization',
    idempotency: 'none',
    requestSchema: AddWritingEmbedOriginRequestSchema,
    responseSchema: WritingEmbedOriginResponseSchema,
    errorStatuses: [400, 401, 403, 409, 429, 500, 503],
  },
  'organizations.writingEmbedOrigins.remove': {
    openApi: {
      summary: 'Remove a Writing iframe origin',
      description:
        'Active owners and admins of an active Organization can remove one origin from the selected environment. Open iframe sessions on that origin stop working. Removal can withdraw a legacy origin that no longer passes current validation. Removing an origin that is not present succeeds without changing the configuration or recording an audit event.',
      parameters: [
        ORGANIZATION_ID,
        {
          name: 'environment',
          in: 'query',
          required: true,
          schema: { type: 'string', enum: ['production', 'sandbox'] },
        },
        {
          name: 'origin',
          in: 'query',
          required: true,
          schema: { type: 'string', minLength: 1 },
        },
      ],
      successDescription: 'The saved environment configuration.',
    },
    method: 'DELETE',
    path: '/v1/organizations/:organizationId/writing-embed-origins',
    callerAuth: 'bearer',
    organizationResolution: 'path',
    successStatus: 200,
    publishedIdentityScope: 'organization',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: WritingEmbedOriginResponseSchema,
    errorStatuses: [400, 401, 403, 429, 500, 503],
  },
} as const;
