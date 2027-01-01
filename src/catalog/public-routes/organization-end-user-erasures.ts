import {
  GetEndUserErasureResponseSchema,
  StartEndUserErasureRequestSchema,
  StartEndUserErasureResponseSchema,
} from '@/contracts/organization/end-user-erasure';

const ORGANIZATION_ID = {
  name: 'organization_id',
  in: 'path',
  required: true,
  description: 'The Organization whose End-User erasure is managed.',
  schema: { $ref: '#/components/schemas/OrganizationId' },
} as const;

export const ORGANIZATION_END_USER_ERASURE_PUBLIC_ROUTES = {
  'organizations.endUserErasures.start': {
    openApi: {
      summary: 'Start a customer End-User erasure workflow',
      description:
        'Active owners and admins of an active Organization can start erasure for one End-User ID sent in the request body, or receive the active operation already running for the same subject. Explicit acknowledgement of permanent deletion is required. The End-User ID is never placed in a URL, response, log, error, or Organization audit event. New requests for the fenced subject return 409 END_USER_ERASURE_IN_PROGRESS. Erasure cannot complete until AI Speaking has a deletion contract and the 30-day log retention window has elapsed. Refused on the Sandbox host.',
      parameters: [ORGANIZATION_ID],
      successDescription:
        'The started or already active End-User erasure workflow.',
    },
    method: 'POST',
    path: '/v1/organizations/:organizationId/end-user-erasures',
    callerAuth: 'bearer',
    organizationResolution: 'path',
    successStatus: 202,
    publishedIdentityScope: 'organization',
    idempotency: 'none',
    requestSchema: StartEndUserErasureRequestSchema,
    responseSchema: StartEndUserErasureResponseSchema,
    errorStatuses: [400, 401, 403, 429, 500, 503],
  },
  'organizations.endUserErasures.get': {
    openApi: {
      summary: 'Read a customer End-User erasure workflow status',
      description:
        'Active owners and admins of an active Organization can read the coarse workflow status and per-step states for one operation in their Organization. Another Organization operation reads as 404. Internal evidence, error codes, actor IDs, support references, and End-User IDs are never returned. Refused on the Sandbox host.',
      parameters: [
        ORGANIZATION_ID,
        {
          name: 'operation_id',
          in: 'path',
          required: true,
          description: 'The erasure operation identifier.',
          schema: { type: 'string', pattern: '^eue_[0-9A-HJKMNP-TV-Z]{26}$' },
        },
      ],
      successDescription:
        'Coarse workflow status, timestamps, and per-step statuses.',
    },
    method: 'GET',
    path: '/v1/organizations/:organizationId/end-user-erasures/:operationId',
    callerAuth: 'bearer',
    organizationResolution: 'path',
    successStatus: 200,
    publishedIdentityScope: 'organization',
    idempotency: 'none',
    requestSchema: null,
    responseSchema: GetEndUserErasureResponseSchema,
    errorStatuses: [400, 401, 403, 404, 429, 500, 503],
  },
} as const;
