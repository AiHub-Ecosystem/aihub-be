import type { TSchema } from '@sinclair/typebox';

import type { PublicRouteId } from '@/catalog/public-routes';
import { ConfirmMfaEnrollmentResponseSchema } from '@/contracts/auth/mfa';
import { AIHUB_CSRF_HEADER } from '@/modules/auth/public/csrf-header';
import { errorResponse } from '@/openapi/schemas/openapi-error-responses';
import { routeIdentityScopeOf } from '@/openapi/shared/openapi-route-parameters';

import {
  routeCacheControlHeadersOf,
  routeErrorResponsesOf,
  routePathOf,
  routeSchemaOf,
  routeSecurityOf,
} from '@/openapi/shared/openapi-route-responses';
import { mfaPathItems } from './openapi-local-auth-mfa-path-items';
import {
  localAuthResponses,
  publishedLocalAuthRequestSchema,
} from './openapi-local-auth-responses';

export { publishedLocalAuthRequestSchema };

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

// Manual: the shared builder cannot model refresh-cookie 401s, MFA responses, and Set-Cookie headers.
export function localAuthPathItems(): Record<string, Record<string, unknown>> {
  // Keep auth responses intentionally narrow: these routes do not carry API
  // key, assertion, downstream, or idempotency behavior. The success status,
  // the error statuses, and the security entry come from the registry; the
  // response prose stays here.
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

  const {
    registerResponses,
    loginResponses,
    verifyResponses,
    resendResponses,
    forgotPasswordResponses,
    resetPasswordResponses,
    refreshResponses,
    logoutResponses,
    currentUserResponses,
    legalAcceptanceResponses,
  } = localAuthResponses();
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
    ...mfaPathItems(),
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
          'The recovery code set changed, or a retry presents the TOTP step its own committed replacement consumed. Read the MFA status, then start a new regeneration with a fresh TOTP code before showing the codes to the user.',
          [
            'AUTH_RECOVERY_CODES_STALE',
            'AUTH_RECOVERY_CODES_ALREADY_REGENERATED',
          ],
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
    [routePathOf('me.legal-acceptances.create')]: operation(
      'me.legal-acceptances.create',
      'Record current legal document acceptances',
      routeSchemaOf('me.legal-acceptances.create', 'request'),
      legalAcceptanceResponses,
    ),
  };
}
