import { type TObject, type TSchema, Type } from '@sinclair/typebox';

import type { PublicRouteId } from '@/catalog/public-routes';
import {
  ForgotPasswordResponseSchema,
  LoginResponseSchema,
  PASSWORD_POLICY_DESCRIPTION,
  RegisterResponseSchema,
} from '@/contracts/auth/local-auth';
import {
  BeginMfaEnrollmentResponseSchema,
  ConfirmMfaEnrollmentResponseSchema,
} from '@/contracts/auth/mfa';
import { AIHUB_CSRF_HEADER } from '@/modules/auth/public/csrf-header';
import {
  PASSWORD_MAX_CODE_POINTS,
  PASSWORD_MIN_CODE_POINTS,
} from '@/modules/auth/public/local-auth';
import {
  errorResponse,
  errorResponseSchema,
} from '@/openapi/schemas/openapi-error-responses';
import {
  routeAlternateSuccessResponsesOf,
  routeCacheControlHeadersOf,
  routeErrorResponsesOf,
  routeIdentityScopeOf,
  routePathOf,
  routeSchemaOf,
  routeSecurityOf,
} from '@/openapi/shared/openapi-shared';

function refreshInvalidResponse(): Record<string, unknown> {
  return {
    description: 'Refresh credential is missing, invalid, expired, or revoked',
    content: {
      'application/json': {
        schema: errorResponseSchema(['AUTH_REFRESH_TOKEN_INVALID']),
      },
    },
  };
}

/**
 * Cross-site BFF forwarding (ADR-0157): the header exists only on a request
 * forwarded by the Customer Web BFF, whose client secret authenticates the
 * caller and switches the route onto the CSRF contract. A browser never sends
 * it, and same-site answers stay byte-identical without it.
 */
function crossSiteCsrfParameter(): Record<string, unknown> {
  return {
    name: AIHUB_CSRF_HEADER,
    in: 'header',
    required: false,
    schema: { type: 'string' },
    description:
      'Cross-site BFF forwarding only, when the request carries the Customer Web BFF client secret. On login: the pre-login CSRF token the BFF derives from that secret. On refresh and logout: the CSRF token bound to the refresh session, as last returned in the login or refresh response. A forwarded call without a valid token is refused.',
  };
}

export function publishedLocalAuthRequestSchema(schema: TSchema): TSchema {
  // The three routes that publish a password re-state the policy so a generated
  // client enforces it, which means restating the object rather than merging a
  // flag. A non-object schema here is a contract bug, not a document one.
  if (!('properties' in schema)) {
    throw new Error('a published local-auth request must be an object schema');
  }

  const objectSchema = schema as TObject;
  const options =
    objectSchema.additionalProperties === undefined
      ? {}
      : { additionalProperties: objectSchema.additionalProperties };

  return Type.Object(
    {
      ...objectSchema.properties,
      password: Type.String({
        minLength: PASSWORD_MIN_CODE_POINTS,
        maxLength: PASSWORD_MAX_CODE_POINTS,
        description: PASSWORD_POLICY_DESCRIPTION,
      }),
    },
    options,
  );
}

// Manual: the shared builder cannot model refresh-cookie 401s, MFA responses, and Set-Cookie headers.
export function localAuthPathItems(): Record<string, Record<string, unknown>> {
  // Keep auth responses intentionally narrow: these routes do not carry API
  // key, assertion, downstream, or idempotency behavior. The success status,
  // the error statuses, and the security entry come from the registry; the
  // response prose stays here.
  const registerResponses = {
    '201': {
      description: 'Account created and pending email verification',
      content: { 'application/json': { schema: RegisterResponseSchema } },
    },
    ...routeErrorResponsesOf('auth.register'),
  };
  const loginResponses = {
    '200': {
      description: 'Access token issued',
      headers: {
        ...routeCacheControlHeadersOf('auth.login'),
        'Set-Cookie': {
          description: 'The host-only refresh cookie for the new session.',
          schema: { type: 'string' },
        },
      },
      content: { 'application/json': { schema: LoginResponseSchema } },
    },
    ...routeAlternateSuccessResponsesOf('auth.login'),
    ...routeErrorResponsesOf('auth.login'),
  };
  const verifyResponses = {
    '200': {
      ...loginResponses['200'],
      headers: {
        ...routeCacheControlHeadersOf('auth.verify_email'),
        'Set-Cookie': {
          description: 'The host-only refresh cookie for the new session.',
          schema: { type: 'string' },
        },
      },
      description:
        'Verification Sign-in (ADR-0054): the request carried the Signup Browser Binding of the browser that requested this token, which had not signed in yet. Same session as a login.',
    },
    ...routeAlternateSuccessResponsesOf('auth.verify_email'),
    ...routeErrorResponsesOf('auth.verify_email'),
    '400': errorResponse(
      'Malformed request, invalid verification token, or (ADR-0123) a registration password that is missing for a token that needs it or does not match',
      [
        'INVALID_REQUEST',
        'AUTH_VERIFICATION_TOKEN_INVALID',
        'AUTH_VERIFICATION_PASSWORD_INVALID',
      ],
    ),
  };
  const resendResponses = {
    '202': { description: 'Verification resend accepted' },
    ...routeErrorResponsesOf('auth.resend_verification'),
  };
  const forgotPasswordResponses = {
    '202': {
      description: 'Password recovery request accepted',
      content: {
        'application/json': { schema: ForgotPasswordResponseSchema },
      },
    },
    ...routeErrorResponsesOf('auth.forgot_password'),
  };
  const resetPasswordResponses = {
    '204': {
      description: 'Password reset and refresh sessions revoked',
      headers: {
        ...routeCacheControlHeadersOf('auth.reset_password'),
        'Set-Cookie': {
          description: 'An expired host-only refresh cookie.',
          schema: { type: 'string' },
        },
      },
    },
    ...routeErrorResponsesOf('auth.reset_password'),
  };
  const refreshResponses = {
    '200': {
      description: 'Access token issued and refresh cookie rotated',
      headers: {
        ...routeCacheControlHeadersOf('auth.refresh'),
        'Set-Cookie': {
          description: 'The rotated host-only refresh cookie.',
          schema: { type: 'string' },
        },
      },
      content: { 'application/json': { schema: LoginResponseSchema } },
    },
    ...routeErrorResponsesOf('auth.refresh'),
    '401': refreshInvalidResponse(),
  };
  const logoutResponses = {
    '204': {
      description: 'Refresh session revoked and cookie cleared',
      headers: {
        ...routeCacheControlHeadersOf('auth.logout'),
        'Set-Cookie': {
          description: 'An expired host-only refresh cookie.',
          schema: { type: 'string' },
        },
      },
    },
    ...routeErrorResponsesOf('auth.logout'),
  };
  const currentUserResponses = {
    '200': {
      description: 'The authenticated AIHUB User Account profile',
      headers: {
        ...routeCacheControlHeadersOf('me.profile.read'),
      },
      content: {
        'application/json': {
          schema: routeSchemaOf('me.profile.read', 'response'),
        },
      },
    },
    ...routeErrorResponsesOf('me.profile.read'),
  };

  const operation = (
    operationId: PublicRouteId,
    summary: string,
    schema: TSchema,
    responses: Record<string, unknown>,
    requestBodyRequired = true,
    extraParameters: Record<string, unknown>[] = [],
  ): Record<string, unknown> => ({
    post: {
      operationId,
      summary,
      ...routeIdentityScopeOf(operationId),
      ...routeSecurityOf(operationId),
      parameters: [
        { $ref: '#/components/parameters/CorrelationId' },
        ...extraParameters,
      ],
      requestBody: {
        required: requestBodyRequired,
        content: { 'application/json': { schema } },
      },
      responses,
    },
  });

  return {
    [routePathOf('auth.register')]: operation(
      'auth.register',
      'Register a local AIHUB account',
      publishedLocalAuthRequestSchema(
        routeSchemaOf('auth.register', 'request'),
      ),
      registerResponses,
    ),
    [routePathOf('auth.login')]: operation(
      'auth.login',
      'Issue a User Access JWT',
      publishedLocalAuthRequestSchema(routeSchemaOf('auth.login', 'request')),
      loginResponses,
      true,
      [crossSiteCsrfParameter()],
    ),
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
          'A valid code enables the factor and returns eight recovery codes once. Their hashes and the security notification are committed in the same transaction.',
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
    [routePathOf('auth.mfa.recovery_codes.regenerate')]: operation(
      'auth.mfa.recovery_codes.regenerate',
      'Replace the signed-in account recovery codes',
      publishedLocalAuthRequestSchema(
        routeSchemaOf('auth.mfa.recovery_codes.regenerate', 'request'),
      ),
      {
        '200': {
          description:
            'Eight new recovery codes, shown once. The previous set is invalid.',
          headers: routeCacheControlHeadersOf(
            'auth.mfa.recovery_codes.regenerate',
          ),
          content: {
            'application/json': { schema: ConfirmMfaEnrollmentResponseSchema },
          },
        },
        ...routeErrorResponsesOf('auth.mfa.recovery_codes.regenerate'),
        '409': errorResponse(
          'The recovery code set changed. Read the MFA status before trying again.',
          ['AUTH_RECOVERY_CODES_STALE'],
        ),
      },
    ),
    [routePathOf('auth.verify_email')]: operation(
      'auth.verify_email',
      'Verify a local account email address',
      routeSchemaOf('auth.verify_email', 'request'),
      verifyResponses,
    ),
    [routePathOf('auth.resend_verification')]: operation(
      'auth.resend_verification',
      'Request a verification email resend',
      routeSchemaOf('auth.resend_verification', 'request'),
      resendResponses,
    ),
    [routePathOf('auth.forgot_password')]: operation(
      'auth.forgot_password',
      'Request a password reset email',
      routeSchemaOf('auth.forgot_password', 'request'),
      forgotPasswordResponses,
    ),
    [routePathOf('auth.reset_password')]: operation(
      'auth.reset_password',
      'Reset a local account password',
      publishedLocalAuthRequestSchema(
        routeSchemaOf('auth.reset_password', 'request'),
      ),
      resetPasswordResponses,
    ),
    [routePathOf('auth.refresh')]: operation(
      'auth.refresh',
      'Rotate a refresh session and issue a User Access JWT',
      routeSchemaOf('auth.refresh', 'request'),
      refreshResponses,
      false,
      [crossSiteCsrfParameter()],
    ),
    [routePathOf('auth.logout')]: operation(
      'auth.logout',
      'Revoke the current refresh session',
      routeSchemaOf('auth.logout', 'request'),
      logoutResponses,
      false,
      [crossSiteCsrfParameter()],
    ),
    [routePathOf('me.profile.read')]: {
      get: {
        operationId: 'me.profile.read',
        summary: 'Read the current AIHUB account profile',
        ...routeIdentityScopeOf('me.profile.read'),
        ...routeSecurityOf('me.profile.read'),
        parameters: [{ $ref: '#/components/parameters/CorrelationId' }],
        responses: currentUserResponses,
      },
    },
  };
}
