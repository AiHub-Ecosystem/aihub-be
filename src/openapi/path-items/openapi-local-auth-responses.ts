import { type TObject, type TSchema, Type } from '@sinclair/typebox';

import {
  ForgotPasswordResponseSchema,
  LoginResponseSchema,
  PASSWORD_POLICY_DESCRIPTION,
  RegisterResponseSchema,
} from '@/contracts/auth/local-auth';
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
  routeSchemaOf,
} from '@/openapi/shared/openapi-route-responses';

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

export function localAuthResponses(): {
  registerResponses: Record<string, unknown>;
  loginResponses: Record<string, unknown>;
  verifyResponses: Record<string, unknown>;
  resendResponses: Record<string, unknown>;
  forgotPasswordResponses: Record<string, unknown>;
  resetPasswordResponses: Record<string, unknown>;
  refreshResponses: Record<string, unknown>;
  logoutResponses: Record<string, unknown>;
  currentUserResponses: Record<string, unknown>;
  legalAcceptanceResponses: Record<string, unknown>;
} {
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
  const legalAcceptanceResponses = {
    '200': {
      description: 'Current legal acceptance status',
      headers: { ...routeCacheControlHeadersOf('me.legal-acceptances.create') },
      content: {
        'application/json': {
          schema: routeSchemaOf('me.legal-acceptances.create', 'response'),
        },
      },
    },
    ...routeErrorResponsesOf('me.legal-acceptances.create'),
  };

  return {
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
  };
}
