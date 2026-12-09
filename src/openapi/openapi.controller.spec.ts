import { promisify } from 'node:util';
import { gunzipSync, gzip } from 'node:zlib';

import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import {
  type PublicApiMajorDef,
  latestPublicApiMajor,
} from '@/catalog/majors/public-api-majors';
import { OPENAPI_DOCUMENT_ROUTES } from '@/catalog/public-routes/openapi-document-routes';
import { USER_ACCOUNT_REPOSITORY } from '@/modules/auth/accounts/application/user-account.port';
import type { LocalAccountStatus } from '@/modules/auth/local-credentials/public/local-auth';
import { AUTH_RATE_LIMITER } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { ALLOW_ALL_AUTH_RATE_LIMITER } from '@/modules/auth/testing/stubs/allow-all-auth-rate-limiter';
import {
  NO_USER_ACCESS_TOKEN_REVOCATIONS,
  verifiedUserAccessToken,
} from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';
import { USER_ACCESS_TOKEN_REVOCATION_RECORD } from '@/modules/auth/user-access-tokens/application/user-access-token-revocation-record.port';
import { USER_ACCESS_DPOP_POLICY } from '@/modules/auth/web-sessions/application/access-token/user-access-token-dpop.port';
import { USER_ACCESS_TOKEN_VERIFIER } from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import { UserAccessJwtGuard } from '@/modules/auth/web-sessions/presentation/guards/user-access-jwt.guard';
import { HttpExceptionFilter } from '@/modules/metering/public/http-exception-filter';
import { buildOpenApiDocument } from '@/openapi/document/build-openapi-document';
import { registerRequestHooks } from '@/register-request-hooks';
import {
  OpenApiController,
  docsPage,
  versionedDocumentMajor,
} from './openapi.controller';

describe('OpenApiController', () => {
  let app: NestFastifyApplication;
  let status: LocalAccountStatus;
  let revoked: boolean;
  let invalidToken: boolean;
  let remainingReads: number;
  let compress: boolean;

  beforeEach(() => {
    status = 'active';
    revoked = false;
    invalidToken = false;
    remainingReads = Number.POSITIVE_INFINITY;
    compress = false;
  });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [OpenApiController],
      providers: [
        UserAccessJwtGuard,
        {
          provide: AUTH_RATE_LIMITER,
          useValue: {
            ...ALLOW_ALL_AUTH_RATE_LIMITER,
            consume: async () => ({
              allowed: remainingReads-- > 0,
              retryAfterMs: 1_000,
            }),
          },
        },
        {
          provide: USER_ACCESS_TOKEN_VERIFIER,
          useValue: {
            verify: async () => {
              if (invalidToken) throw new Error('Invalid token');
              return verifiedUserAccessToken('active-user', 'test-token');
            },
          },
        },
        {
          provide: USER_ACCESS_TOKEN_REVOCATION_RECORD,
          useValue: {
            ...NO_USER_ACCESS_TOKEN_REVOCATIONS,
            isRevoked: async () => revoked,
          },
        },
        {
          provide: USER_ACCOUNT_REPOSITORY,
          useValue: { findUserAccountStatus: async () => status },
        },
        {
          provide: USER_ACCESS_DPOP_POLICY,
          useValue: {
            mode: 'off',
            verifier: { verify: async () => undefined },
          },
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    registerRequestHooks(app.getHttpAdapter().getInstance(), undefined);
    // Model content coding by an intermediary after the controller's decision.
    app
      .getHttpAdapter()
      .getInstance()
      .addHook('onSend', async (request, reply, payload) => {
        if (
          compress &&
          request.headers['accept-encoding'] === 'gzip' &&
          reply.statusCode === 200 &&
          typeof payload === 'string'
        ) {
          reply.header('Content-Encoding', 'gzip');
          return promisify(gzip)(payload);
        }
        return payload;
      });
    app.useGlobalFilters(
      new HttpExceptionFilter({ finalize: async () => undefined }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns an ETag and a bodyless conditional response with the same cache metadata', async () => {
    const headers = { authorization: 'Bearer test.payload.signature' };
    const full = await app.inject({ url: '/openapi.json', headers });
    expect(full.headers.etag).toEqual(
      expect.stringMatching(/^W\/"[a-f0-9]{64}"$/u),
    );
    expect(full.headers['cache-control']).toBe('no-store');
    expect(full.headers.vary).toBe('Accept-Encoding');
    const conditional = await app.inject({
      url: '/openapi.json',
      headers: { ...headers, 'if-none-match': String(full.headers.etag) },
    });
    expect(conditional.statusCode).toBe(304);
    expect(conditional.payload).toBe('');
    expect(conditional.headers.etag).toBe(full.headers.etag);
    expect(conditional.headers['cache-control']).toBe('no-store');
    expect(conditional.headers.vary).toBe(full.headers.vary);
    expect(conditional.headers.date).toEqual(expect.any(String));
    expect(conditional.headers['content-length']).toBeUndefined();
  });

  it('keeps weak validation correct across an actual gzip transformation', async () => {
    const headers = { authorization: 'Bearer test.payload.signature' };
    const identity = await app.inject({ url: '/openapi.json', headers });
    compress = true;
    const encoded = await app.inject({
      url: '/openapi.json',
      headers: { ...headers, 'accept-encoding': 'gzip' },
    });
    expect(encoded.headers['content-encoding']).toBe('gzip');
    expect(encoded.rawPayload).not.toEqual(identity.rawPayload);
    expect(gunzipSync(encoded.rawPayload).toString()).toBe(identity.payload);
    expect(encoded.headers.etag).toBe(identity.headers.etag);
    const conditional = await app.inject({
      url: '/openapi.json',
      headers: { ...headers, 'if-none-match': String(encoded.headers.etag) },
    });
    expect(conditional.statusCode).toBe(304);
    expect(conditional.payload).toBe('');
    expect(conditional.headers.etag).toBe(encoded.headers.etag);
    expect(conditional.headers.vary).toBe('Accept-Encoding');
  });

  it.each(['identity', 'gzip', 'br'])(
    'validates the same semantic representation with Accept-Encoding: %s',
    async (encoding) => {
      const headers = { authorization: 'Bearer test.payload.signature' };
      const full = await app.inject({ url: '/openapi.json', headers });
      const versioned = await app.inject({
        url: `/openapi/v${latestPublicApiMajor().major}.json`,
        headers: { ...headers, 'accept-encoding': encoding },
      });
      expect(versioned.payload).toBe(full.payload);
      expect(versioned.headers.etag).toBe(full.headers.etag);
      // The application and the shipped nginx catch-all do not compress OpenAPI.
      expect(versioned.headers['content-encoding']).toBeUndefined();
      const conditional = await app.inject({
        url: '/openapi.json',
        headers: {
          ...headers,
          'accept-encoding': encoding,
          'if-none-match': `"older", ${String(full.headers.etag).replace(/^W\//u, '')}`,
        },
      });
      expect(conditional.statusCode).toBe(304);
      expect(conditional.payload).toBe('');
      expect(conditional.headers.vary).toBe('Accept-Encoding');
    },
  );

  it.each(
    Object.values(OPENAPI_DOCUMENT_ROUTES).map(({ path }) =>
      path.replace(':document', 'v1.json'),
    ),
  )(
    'keeps authentication, account status, revocation and rate admission on full and conditional reads of %s',
    async (url) => {
      const authorization = 'Bearer test.payload.signature';
      const full = await app.inject({ url, headers: { authorization } });
      expect(full.statusCode).toBe(200);
      for (const ifNoneMatch of [undefined, String(full.headers.etag)]) {
        const headers =
          ifNoneMatch === undefined ? {} : { 'if-none-match': ifNoneMatch };
        const missing = await app.inject({ url, headers });
        expect(missing.statusCode).toBe(401);
        expect(missing.headers['cache-control']).toBe('no-store');
        expect(missing.headers.etag).toBeUndefined();

        for (const refusal of ['invalid', 'disabled', 'revoked', 'limited']) {
          invalidToken = refusal === 'invalid';
          status = refusal === 'disabled' ? 'disabled' : 'active';
          revoked = refusal === 'revoked';
          remainingReads = refusal === 'limited' ? 0 : Number.POSITIVE_INFINITY;
          const response = await app.inject({
            url,
            headers: { ...headers, authorization },
          });
          expect(response.statusCode).toBe(refusal === 'limited' ? 429 : 401);
          expect(response.headers['cache-control']).toBe('no-store');
          expect(response.headers.etag).toBeUndefined();
        }
        invalidToken = false;
        status = 'active';
        revoked = false;
        remainingReads = Number.POSITIVE_INFINITY;
      }
    },
  );

  it('charges full and conditional reads against the same Bearer budget', async () => {
    remainingReads = 2;
    const headers = { authorization: 'Bearer test.payload.signature' };
    const full = await app.inject({ url: '/openapi.json', headers });
    const conditionalHeaders = {
      ...headers,
      'if-none-match': String(full.headers.etag),
    };
    const conditional = await app.inject({
      url: '/openapi.json',
      headers: conditionalHeaders,
    });
    const limited = await app.inject({
      url: '/openapi.json',
      headers: conditionalHeaders,
    });
    expect(full.statusCode).toBe(200);
    expect(conditional.statusCode).toBe(304);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('1');
  });

  it('keeps HEAD bodyless and does not mistake a different major validator for a match', async () => {
    const headers = { authorization: 'Bearer test.payload.signature' };
    const v1 = await app.inject({ url: '/openapi/v1.json', headers });
    const changed = await app.inject({
      url: '/openapi.json',
      headers: { ...headers, 'if-none-match': String(v1.headers.etag) },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(v1.headers.etag);
    for (const condition of ['*', String(changed.headers.etag)]) {
      const head = await app.inject({
        method: 'HEAD',
        url: '/openapi.json',
        headers: { ...headers, 'if-none-match': condition },
      });
      expect(head.statusCode).toBe(304);
      expect(head.payload).toBe('');
      expect(head.headers['cache-control']).toBe('no-store');
    }
  });

  it('serves /openapi.json to an active account, matching the running catalog', async () => {
    const headers = { authorization: 'Bearer test.payload.signature' };
    const response = await app.inject({
      method: 'GET',
      url: '/openapi.json',
      headers,
    });
    const versionedResponse = await app.inject({
      method: 'GET',
      url: `/openapi/v${latestPublicApiMajor().major}.json`,
      headers,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      info: { version: latestPublicApiMajor().contractVersion },
    });
    expect(versionedResponse.statusCode).toBe(200);
    expect(versionedResponse.json()).toEqual(response.json());
    const v1 = await app.inject({
      method: 'GET',
      url: '/openapi/v1.json',
      headers,
    });
    expect(v1.statusCode).toBe(200);
    expect(v1.json()).toMatchObject({ info: { version: '1.26.0' } });
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['content-security-policy']).toBe(
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    // The public contract version is independent from the package version.
    // Round-tripped through JSON on the expected side too: TypeBox schemas
    // carry internal Symbol-keyed metadata that a real HTTP response body
    // (this one included) can never actually transmit.
    const expected: unknown = JSON.parse(
      JSON.stringify(buildOpenApiDocument()),
    );
    expect(response.json()).toEqual(expected);
  });

  it('reuses byte-identical catalog documents across concurrent and repeated HTTP reads', async () => {
    const headers = { authorization: 'Bearer test.payload.signature' };
    for (const major of [
      versionedDocumentMajor('v1.json'),
      latestPublicApiMajor(),
    ]) {
      if (major === undefined) throw new Error('Supported major is missing');
      const url = `/openapi/v${major.major}.json`;
      const expected = JSON.stringify(buildOpenApiDocument(major));
      const responses = await Promise.all(
        Array.from({ length: 8 }, () => app.inject({ url, headers })),
      );
      for (const response of responses) {
        expect(response.statusCode).toBe(200);
        expect(response.payload).toBe(expected);
        expect(response.headers.etag).toBe(responses[0]?.headers.etag);
      }
      const head = await app.inject({ method: 'HEAD', url, headers });
      expect(head.statusCode).toBe(200);
      expect(head.payload).toBe('');
      expect(head.headers.etag).toBe(responses[0]?.headers.etag);
    }
  });

  it('serves /docs as HTML that points Scalar at the same-origin spec endpoint', async () => {
    const headers = { authorization: 'Bearer test.payload.signature' };
    const response = await app.inject({
      method: 'GET',
      url: '/docs',
      headers,
    });
    const versionedResponse = await app.inject({
      method: 'GET',
      url: '/docs?version=v1',
      headers,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['content-security-policy']).toBe(
      "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'sha384-Z2Wz4L/5mCSEGTCpHPw3JIN6+eRxpIwq2sE2QfGtP+hmmwcgJKNVK9zBbfnbjlKN'; style-src 'unsafe-inline'; connect-src 'self'; font-src https://fonts.scalar.com",
    );
    expect(response.payload).toContain('name="version"');
    expect(response.payload).toContain('value="v2" selected');
    expect(response.payload).toContain('data-url="/openapi/v2.json"');
    expect(versionedResponse.statusCode).toBe(200);
    expect(versionedResponse.payload).toContain('data-url="/openapi/v1.json"');
    expect(response.payload).toContain(
      '<script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.83.0" integrity="sha384-Z2Wz4L/5mCSEGTCpHPw3JIN6+eRxpIwq2sE2QfGtP+hmmwcgJKNVK9zBbfnbjlKN" crossorigin="anonymous"></script>',
    );
  });

  it('sets baseline security headers on errors too', async () => {
    const response = await app.inject({ method: 'GET', url: '/missing' });

    expect(response.statusCode).toBe(404);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
  });

  it.each(['/openapi/v3.json', '/openapi/v1', '/openapi/latest.json'])(
    'answers %s, which names no supported major, with 404',
    async (url) => {
      const response = await app.inject({
        method: 'GET',
        url,
        headers: {
          authorization: 'Bearer test.payload.signature',
          'if-none-match': '*',
        },
      });

      expect(response.statusCode).toBe(404);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers.etag).toBeUndefined();
    },
  );
});

describe('versioned contracts with two supported majors and one retired', () => {
  const sunset = {
    successor: 2,
    deprecationAt: '2027-01-01T00:00:00Z',
    sunsetAt: '2028-01-01T00:00:00Z',
  };
  const majors: readonly PublicApiMajorDef[] = [
    {
      major: 1,
      contractVersion: '1.4.0',
      status: 'retired',
      releasedAt: '2026-10-27',
      sunset,
    },
    {
      major: 2,
      contractVersion: '2.3.0',
      status: 'supported',
      releasedAt: '2027-01-01',
      sunset: { ...sunset, successor: 3, sunsetAt: '2029-01-01T00:00:00Z' },
    },
    {
      major: 3,
      contractVersion: '3.0.0',
      status: 'supported',
      releasedAt: '2028-01-01',
    },
  ];

  it('serves each supported major and no retired one', () => {
    expect(versionedDocumentMajor('v2.json', majors)?.contractVersion).toBe(
      '2.3.0',
    );
    expect(versionedDocumentMajor('v3.json', majors)?.contractVersion).toBe(
      '3.0.0',
    );
    expect(versionedDocumentMajor('v1.json', majors)).toBeUndefined();
    expect(versionedDocumentMajor('v4.json', majors)).toBeUndefined();
  });

  it('builds each document from its own major only', () => {
    const document = buildOpenApiDocument({
      major: 3,
      contractVersion: '3.0.0',
      status: 'supported',
      releasedAt: '2028-01-01',
    }) as { info: { version: string }; paths: Record<string, unknown> };

    expect(document.info.version).toBe('3.0.0');
    expect(Object.keys(document.paths)).toEqual([]);
  });

  it('lists only supported majors in the /docs selector, newest marked current', () => {
    const page = docsPage('v2', majors);

    expect(page).toContain('<option value="v3">v3 (current)</option>');
    expect(page).toContain('<option value="v2" selected>v2</option>');
    expect(page).not.toContain('value="v1"');
    expect(page).toContain('data-url="/openapi/v2.json"');
  });
});
