import { findPublicApiMajor } from '@/catalog/majors/public-api-majors';
import {
  type OpenApiDocument,
  SANDBOX_MINT_PATH,
  build,
  requestProperty,
} from '../../../test/support/openapi/build-openapi-document.spec-support';
import { buildOpenApiDocument } from './build-openapi-document';
describe('buildOpenApiDocument', () => {
  it('documents Verification Sign-in on verify-email and the optional Signup Browser Binding', () => {
    const doc = build();
    const verify = doc.paths['/v1/auth/verify-email']?.post;

    expect(Object.keys(verify?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '204']),
    );
    expect(JSON.stringify(verify?.responses?.['200'])).toContain('Set-Cookie');
    for (const path of [
      '/v1/auth/register',
      '/v1/auth/resend-verification',
      '/v1/auth/verify-email',
    ]) {
      expect(
        requestProperty(doc.paths[path]?.post, 'browser_binding'),
      ).toMatchObject({ type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' });
    }
  });

  it('documents local auth as unauthenticated and keeps token/password fields out of responses', () => {
    const doc = build();
    const register = doc.paths['/v1/auth/register']?.post;
    const login = doc.paths['/v1/auth/login']?.post;
    const verify = doc.paths['/v1/auth/verify-email']?.post;
    const resend = doc.paths['/v1/auth/resend-verification']?.post;
    const forgot = doc.paths['/v1/auth/forgot-password']?.post;
    const reset = doc.paths['/v1/auth/reset-password']?.post;
    const refresh = doc.paths['/v1/auth/refresh']?.post;
    const logout = doc.paths['/v1/auth/logout']?.post;

    for (const operation of [register, login, reset]) {
      const password = requestProperty(operation, 'password');
      expect(password).toMatchObject({
        type: 'string',
        minLength: 12,
        maxLength: 128,
        description: '12–128 Unicode code points; no normalization.',
      });
      expect(password?.['format']).toBeUndefined();
    }

    expect(login?.responses['409']).toBeUndefined();
    expect(verify?.responses['409']).toBeUndefined();
    expect(resend?.responses['409']).toBeUndefined();
    expect(forgot?.responses['409']).toBeUndefined();
    expect(reset?.responses['409']).toBeUndefined();
    expect(refresh?.responses['409']).toBeUndefined();
    expect(logout?.responses['409']).toBeUndefined();
    expect(register?.security).toEqual([]);
    expect(login?.security).toEqual([]);
    expect(login?.responses['200']).toBeDefined();
    expect(JSON.stringify(login?.responses['200'])).toContain('no-store');
    expect(JSON.stringify(login?.responses['200'])).not.toContain('password');
    expect(register?.responses['201']).toBeDefined();
    expect(verify?.responses['204']).toBeDefined();
    expect(JSON.stringify(verify?.responses['204'])).toContain(
      'same unexpired token that activated',
    );
    expect(resend?.responses['202']).toBeDefined();
    expect(forgot?.security).toEqual([]);
    expect(forgot?.responses['202']).toBeDefined();
    expect(JSON.stringify(forgot?.responses['202'])).toContain('message');
    expect(reset?.security).toEqual([]);
    expect(reset?.responses['204']).toBeDefined();
    expect(JSON.stringify(reset?.responses['204'])).toContain('no-store');
    expect(JSON.stringify(reset?.responses['204'])).toContain('Set-Cookie');
    expect(refresh?.security).toEqual([{ RefreshCookie: [] }]);
    expect(refresh?.requestBody?.required).toBe(false);
    expect(refresh?.responses['200']).toBeDefined();
    expect(JSON.stringify(refresh?.responses['200'])).toContain('Set-Cookie');
    expect(JSON.stringify(refresh?.responses['401'])).toContain(
      'AUTH_REFRESH_TOKEN_INVALID',
    );
    expect(JSON.stringify(refresh?.responses['401'])).not.toContain(
      'AUTH_CREDENTIALS_INVALID',
    );
    expect(logout?.security).toEqual([{ RefreshCookie: [] }]);
    expect(logout?.requestBody?.required).toBe(false);
    expect(logout?.responses['204']).toBeDefined();
    expect(JSON.stringify(register?.responses['201'])).not.toContain(
      'password',
    );
    expect(JSON.stringify(register?.responses['201'])).not.toContain('token');
  });

  // One refusal for the whole authentication surface, so the header is documented
  // on every authentication 429 rather than on the routes that happened to set the
  // flag first. A hardcoded list of those routes is what let the other eight drift.
  it('documents the Retry-After header on every authentication lockout', () => {
    const doc = build();
    const authenticationRoutes: string[] = [];
    const authenticationRefs: unknown[] = [];
    const otherRefs: unknown[] = [];
    for (const [path, operations] of Object.entries(doc.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        const lockout = (
          operation as { responses?: Record<string, { $ref?: unknown }> }
        ).responses?.['429'];
        if (lockout === undefined || method === 'head') {
          continue;
        }
        if (path.startsWith('/v1/auth')) {
          authenticationRoutes.push(`${method} ${path}`);
          authenticationRefs.push(lockout.$ref);
        } else {
          otherRefs.push(lockout.$ref);
        }
      }
    }

    expect(authenticationRefs.length).toBeGreaterThan(0);
    expect(authenticationRefs).toEqual(
      authenticationRoutes.map(() => '#/components/responses/AuthRateLimited'),
    );
    expect(otherRefs).not.toContain('#/components/responses/AuthRateLimited');
    const mfaHeadLockout = doc.paths['/v1/auth/mfa']?.head?.responses['429'];
    expect(mfaHeadLockout).toHaveProperty('headers.Retry-After');
    expect(mfaHeadLockout).not.toHaveProperty('content');
    // The routes that answered with a header before this rule existed, kept so a
    // future registry edit that drops one of them is visible here.
    expect(authenticationRoutes).toEqual(
      expect.arrayContaining([
        'post /v1/auth/login',
        'post /v1/auth/web-sessions',
        'post /v1/auth/mfa/enrollment',
        'post /v1/auth/mfa/enrollment/confirm',
        'delete /v1/auth/mfa',
        'get /v1/auth/mfa',
        'post /v1/auth/mfa/recovery-codes/regenerate',
        'post /v1/auth/register',
        'post /v1/auth/forgot-password',
        'post /v1/auth/reset-password',
      ]),
    );
    expect(doc.components.responses['AuthRateLimited']).toMatchObject({
      headers: {
        'Retry-After': {
          schema: { type: 'string', pattern: '^[0-9]+$' },
        },
      },
    });
  });

  it('documents unreadable-seed failures only on routes that can read a seed', () => {
    const doc = build();
    const seedReadingRoutes = [
      doc.paths['/v1/auth/login']?.post,
      doc.paths['/v1/auth/web-sessions']?.post,
      doc.paths['/v1/auth/mfa/enrollment/confirm']?.post,
      doc.paths['/v1/auth/mfa']?.delete,
      doc.paths['/v1/auth/mfa/recovery-codes/regenerate']?.post,
      doc.paths['/v1/auth/close-account']?.post,
    ];
    for (const route of seedReadingRoutes) {
      expect(JSON.stringify(route?.responses['503'])).toContain(
        'AUTH_MFA_UNAVAILABLE',
      );
      expect(JSON.stringify(route?.responses['503'])).toContain(
        'AUTH_ARGON2_CAPACITY',
      );
    }
    expect(JSON.stringify(doc.components.responses['Error503'])).not.toContain(
      'AUTH_MFA_UNAVAILABLE',
    );
    expect(doc.paths['/v1/auth/register']?.post?.responses['503']).toEqual({
      $ref: '#/components/responses/Error503',
    });
  });

  it('documents Argon2 capacity refusals on every password hashing route', () => {
    const doc = build();
    const routes = [
      doc.paths['/v1/auth/register']?.post,
      doc.paths['/v1/auth/login']?.post,
      doc.paths['/v1/auth/web-sessions']?.post,
      doc.paths['/v1/auth/mfa/enrollment']?.post,
      doc.paths['/v1/auth/mfa']?.delete,
      doc.paths['/v1/auth/mfa/recovery-codes/regenerate']?.post,
      doc.paths['/v1/auth/reset-password']?.post,
    ];

    expect(routes.every((route) => route?.responses['503'] !== undefined)).toBe(
      true,
    );
    const serviceUnavailable = JSON.stringify(
      doc.components.responses['Error503'],
    );
    expect(serviceUnavailable).toContain('AUTH_ARGON2_CAPACITY');
    expect(serviceUnavailable).toContain('Retry-After');
  });

  // Every refusal that carries retry_after_ms also sends Retry-After (#403), so
  // a 429 outside authentication documents the header too.
  it('documents the retry header on a non-authentication lockout', () => {
    const doc = build();
    const operation =
      doc.paths['/v1/organizations/{organization_id}/invitations']?.post;

    expect(operation?.responses['429']).toEqual({
      $ref: '#/components/responses/Error429',
    });
    expect(JSON.stringify(doc.components.responses['Error429'])).toContain(
      'Retry-After',
    );
  });

  it('documents the per-address retry header on all five IELTS content routes', () => {
    const major = findPublicApiMajor(2);
    expect(major).toBeDefined();
    const doc = buildOpenApiDocument(major) as OpenApiDocument;
    const contentRoutes = [
      doc.paths['/v2/ielts/writing/task1/templates']?.get,
      doc.paths['/v2/ielts/writing/task2/templates']?.get,
      doc.paths['/v2/ielts/speaking/library']?.get,
      doc.paths['/v2/ielts/listening/tests']?.get,
      doc.paths['/v2/ielts/reading/tests']?.get,
    ];

    expect(contentRoutes.map((route) => route?.responses['429'])).toEqual(
      contentRoutes.map(() => ({
        $ref: '#/components/responses/ClientAddressRateLimited',
      })),
    );
    expect(doc.components.responses['ClientAddressRateLimited']).toMatchObject({
      headers: {
        'Retry-After': {
          schema: { type: 'string', pattern: '^[0-9]+$' },
        },
      },
      content: {
        'application/json': {
          schema: {
            properties: {
              error: {
                properties: { code: { 'x-extensible-enum': ['RATE_LIMITED'] } },
              },
            },
          },
        },
      },
    });
  });

  it('publishes only verification-specific Web Session failures', () => {
    const responses =
      build().paths['/v1/auth/web-sessions/verification']?.post?.responses;
    const unauthorized = JSON.stringify(responses?.['401']);
    expect(unauthorized).toContain('UNAUTHORIZED');
    expect(unauthorized).not.toContain('AUTH_CREDENTIALS_INVALID');
    expect(unauthorized).not.toContain('password');
    expect(JSON.stringify(responses?.['400'])).toContain(
      'AUTH_VERIFICATION_TOKEN_INVALID',
    );
  });

  it('keeps the v2-only content rate-limit response out of the v1 document', () => {
    expect(
      build().components.responses['ClientAddressRateLimited'],
    ).toBeUndefined();
  });

  it('labels the Web Session route as server-to-server for the Customer Web BFF', () => {
    const doc = build();
    const operation = doc.paths['/v1/auth/web-sessions']?.post;
    const scheme = doc.components.securitySchemes?.['BffClientSecret'] as
      | Record<string, unknown>
      | undefined;

    expect(operation?.operationId).toBe('auth.web_sessions.create');
    expect(operation?.security).toEqual([{ BffClientSecret: [] }]);
    expect(operation?.responses['201']).toBeDefined();
    expect(JSON.stringify(operation?.responses['201'])).toContain('no-store');
    // One generic 401: a wrong client secret and a wrong password answer alike.
    expect(JSON.stringify(operation?.responses['401'])).toContain(
      'AUTH_CREDENTIALS_INVALID',
    );
    expect(JSON.stringify(operation?.responses['401'])).toContain(
      'UNAUTHORIZED',
    );
    expect(scheme).toMatchObject({
      type: 'apiKey',
      in: 'header',
      name: 'X-AIHUB-Client-Secret',
    });
    expect(scheme?.['description']).toContain('Server-to-server only');
    expect(scheme?.['description']).toContain('Customer Web BFF');
  });

  it('documents Verification Sign-in as the same server-to-server group', () => {
    const operation = build().paths['/v1/auth/web-sessions/verification']?.post;

    expect(operation?.operationId).toBe('auth.web_sessions.verification');
    expect(operation?.security).toEqual([{ BffClientSecret: [] }]);
    expect(operation?.description).toContain('Server-to-server only');
    expect(operation?.description).toContain('Customer Web BFF');
    // 204 is the verify-only answer, not an error.
    expect(operation?.responses['204']).toBeDefined();
    expect(operation?.responses['201']).toBeDefined();
    expect(JSON.stringify(operation?.responses['201'])).toContain('no-store');
    const request = JSON.stringify(operation?.requestBody);
    expect(request).toContain('browser_binding');
    // ADR-0123: the registration password is optional, and it is compared with
    // the stored one, so the request publishes no password policy to re-state.
    const requestBody = operation?.requestBody as {
      content: {
        'application/json': {
          schema: { properties: Record<string, Record<string, unknown>> };
        };
      };
    };
    const properties =
      requestBody.content['application/json'].schema.properties;
    expect(properties['password']).toBeDefined();
    expect(properties['password']).not.toHaveProperty('format');
    expect(JSON.stringify(operation?.responses['400'])).toContain(
      'AUTH_VERIFICATION_PASSWORD_INVALID',
    );
  });

  it('documents the exchange as the same server-to-server group', () => {
    const doc = build();
    const operation = doc.paths['/v1/auth/web-sessions/exchange']?.post;

    expect(operation?.operationId).toBe('auth.web_sessions.exchange');
    expect(operation?.security).toEqual([{ BffClientSecret: [] }]);
    expect(operation?.description).toContain('Server-to-server only');
    expect(operation?.description).toContain('Customer Web BFF');
    // Same envelope as login, and the BFF is told it may cache the JWT: that is
    // the whole reason the route can be stateless.
    const success = JSON.stringify(operation?.responses['200']);
    expect(success).toContain('access_token');
    expect(success).toContain('no-store');
    expect(operation?.description).toContain('cache one in process');
    // The published contract states the sliding renewal, so a BFF can reason
    // about when it is asked to sign in again.
    expect(operation?.description).toContain('30 days forward');
    // One generic code for every unusable session, plus the client secret one.
    const refused = JSON.stringify(operation?.responses['401']);
    expect(refused).toContain('AUTH_WEB_SESSION_INVALID');
    expect(refused).toContain('UNAUTHORIZED');
    expect(refused).not.toContain('AUTH_REFRESH_TOKEN_INVALID');
    // The token is a body field, and nothing publishes a way to pass it in a
    // cookie or a header.
    expect(JSON.stringify(operation?.requestBody)).toContain(
      'web_session_token',
    );
    expect(JSON.stringify(operation)).not.toContain('Set-Cookie');
  });

  it('documents logout as the same server-to-server group, with no body and no session failure', () => {
    const operation = build().paths['/v1/auth/web-sessions/logout']?.post;

    expect(operation?.operationId).toBe('auth.web_sessions.logout');
    expect(operation?.security).toEqual([{ BffClientSecret: [] }]);
    expect(operation?.description).toContain('Server-to-server only');
    expect(operation?.description).toContain('Customer Web BFF');
    // One bodyless answer for every case, which is the reason a generated client
    // needs no error handling here beyond the two failures it can meet.
    const noContent = operation?.responses['204'] as
      | Record<string, unknown>
      | undefined;
    expect(noContent).toBeDefined();
    expect(noContent?.['content']).toBeUndefined();
    expect(JSON.stringify(operation?.responses['204'])).toContain('no-store');
    const refused = JSON.stringify(operation?.responses['401']);
    expect(refused).toContain('UNAUTHORIZED');
    expect(refused).not.toContain('AUTH_WEB_SESSION_INVALID');
    // Only the presented session, and never a route that ends them all.
    expect(operation?.description).toContain('the presented session');
    expect(operation?.description).toContain('no log-out-all-devices route');
    expect(JSON.stringify(build().paths)).not.toContain(
      '/v1/auth/web-sessions/all',
    );
    expect(JSON.stringify(operation?.requestBody)).toContain(
      'web_session_token',
    );
    expect(JSON.stringify(operation)).not.toContain('Set-Cookie');
  });

  it('mints without an assertion, because issuing one is what it does', () => {
    const mint = build().paths[SANDBOX_MINT_PATH]?.post;
    const parameterRefs = (mint?.parameters ?? []).map(
      (parameter) => parameter['$ref'],
    );

    expect(parameterRefs).not.toContain('#/components/parameters/UserIdentity');
    expect(mint?.['x-identity-scope']).toBe('organization');
    expect(mint?.['x-required-scope']).toBeUndefined();
  });
});
