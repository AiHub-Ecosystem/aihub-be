import {
  BeginMfaEnrollmentResponseSchema,
  ConfirmMfaEnrollmentResponseSchema,
} from '@/contracts/auth/mfa';
import { routeIdentityScopeOf } from '@/openapi/shared/openapi-route-parameters';

import {
  routeCacheControlHeadersOf,
  routeErrorResponsesOf,
  routePathOf,
  routeSchemaOf,
  routeSecurityOf,
} from '@/openapi/shared/openapi-route-responses';

export function mfaPathItems(): Record<string, Record<string, unknown>> {
  return {
    [routePathOf('auth.mfa.enrollment')]: {
      post: {
        operationId: 'auth.mfa.enrollment',
        summary: 'Begin TOTP enrollment',
        description:
          'Requires a fresh password. The encrypted pending secret is disclosed only by this no-store response; confirm it before the factor is enabled.',
        ...routeIdentityScopeOf('auth.mfa.enrollment'),
        ...routeSecurityOf('auth.mfa.enrollment'),
        parameters: [{ $ref: '#/components/parameters/CorrelationId' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: routeSchemaOf('auth.mfa.enrollment', 'request'),
            },
          },
        },
        responses: {
          '200': {
            description:
              'Pending authenticator secret and otpauth URI; shown before confirmation only.',
            headers: routeCacheControlHeadersOf('auth.mfa.enrollment'),
            content: {
              'application/json': { schema: BeginMfaEnrollmentResponseSchema },
            },
          },
          ...routeErrorResponsesOf('auth.mfa.enrollment'),
        },
      },
    },
    [routePathOf('auth.mfa.enrollment.confirm')]: {
      post: {
        operationId: 'auth.mfa.enrollment.confirm',
        summary: 'Confirm TOTP enrollment',
        description:
          'A valid code enables the factor and returns eight recovery codes once. Their hashes and the security notification are committed in the same transaction. A retry after a lost response finds the factor enabled and answers `409 AUTH_MFA_ALREADY_ENABLED`: read the MFA status and regenerate the Recovery Codes with a fresh TOTP code to get a new set.',
        ...routeIdentityScopeOf('auth.mfa.enrollment.confirm'),
        ...routeSecurityOf('auth.mfa.enrollment.confirm'),
        parameters: [{ $ref: '#/components/parameters/CorrelationId' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: routeSchemaOf('auth.mfa.enrollment.confirm', 'request'),
            },
          },
        },
        responses: {
          '200': {
            description:
              'One-time recovery codes. Store them securely; AIHUB cannot show them again.',
            headers: routeCacheControlHeadersOf('auth.mfa.enrollment.confirm'),
            content: {
              'application/json': {
                schema: ConfirmMfaEnrollmentResponseSchema,
              },
            },
          },
          ...routeErrorResponsesOf('auth.mfa.enrollment.confirm'),
        },
      },
    },
    [routePathOf('auth.mfa.remove')]: {
      get: {
        operationId: 'auth.mfa.status',
        summary: 'Read MFA status and the number of remaining recovery codes',
        ...routeIdentityScopeOf('auth.mfa.status'),
        ...routeSecurityOf('auth.mfa.status'),
        parameters: [{ $ref: '#/components/parameters/CorrelationId' }],
        responses: {
          '200': {
            description:
              'MFA status and the current set version when the factor is enabled.',
            headers: routeCacheControlHeadersOf('auth.mfa.status'),
            content: {
              'application/json': {
                schema: routeSchemaOf('auth.mfa.status', 'response'),
              },
            },
          },
          ...routeErrorResponsesOf('auth.mfa.status'),
        },
      },
      delete: {
        operationId: 'auth.mfa.remove',
        summary: 'Remove TOTP factor',
        description:
          'Requires a fresh password or TOTP code. Removal ends all Refresh Sessions and Web Sessions; already-issued stateless User Access JWTs remain valid for at most 15 minutes.',
        ...routeIdentityScopeOf('auth.mfa.remove'),
        ...routeSecurityOf('auth.mfa.remove'),
        parameters: [{ $ref: '#/components/parameters/CorrelationId' }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: routeSchemaOf('auth.mfa.remove', 'request'),
            },
          },
        },
        responses: {
          '204': {
            description: 'Factor removed and durable sessions revoked.',
            headers: routeCacheControlHeadersOf('auth.mfa.remove'),
          },
          ...routeErrorResponsesOf('auth.mfa.remove'),
        },
      },
    },
  };
}
