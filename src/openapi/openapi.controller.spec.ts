import { gunzipSync } from 'node:zlib';

import { latestPublicApiMajor } from '@/catalog/majors/public-api-majors';
import { OPENAPI_DOCUMENT_ROUTES } from '@/catalog/public-routes/openapi-document-routes';
import { buildOpenApiDocument } from '@/openapi/document/build-openapi-document';
import { versionedDocumentMajor } from './openapi.controller';

import { OpenApiControllerHarness } from '../../test/support/openapi/openapi.controller.spec-support';

describe('OpenApiController', () => {
  const harness = new OpenApiControllerHarness();

  beforeEach(() => harness.reset());

  beforeAll(() => harness.init());

  afterAll(() => harness.close());
  it('returns an ETag and a bodyless conditional response with the same cache metadata', async () => {
    const headers = { authorization: 'Bearer test.payload.signature' };
    const full = await harness.app.inject({ url: '/openapi.json', headers });
    expect(full.headers.etag).toEqual(
      expect.stringMatching(/^W\/"[a-f0-9]{64}"$/u),
    );
    expect(full.headers['cache-control']).toBe('no-store');
    expect(full.headers.vary).toBe('Accept-Encoding');
    const conditional = await harness.app.inject({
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
    const identity = await harness.app.inject({
      url: '/openapi.json',
      headers,
    });
    harness.compress = true;
    const encoded = await harness.app.inject({
      url: '/openapi.json',
      headers: { ...headers, 'accept-encoding': 'gzip' },
    });
    expect(encoded.headers['content-encoding']).toBe('gzip');
    expect(encoded.rawPayload).not.toEqual(identity.rawPayload);
    expect(gunzipSync(encoded.rawPayload).toString()).toBe(identity.payload);
    expect(encoded.headers.etag).toBe(identity.headers.etag);
    const conditional = await harness.app.inject({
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
      const full = await harness.app.inject({ url: '/openapi.json', headers });
      const versioned = await harness.app.inject({
        url: `/openapi/v${latestPublicApiMajor().major}.json`,
        headers: { ...headers, 'accept-encoding': encoding },
      });
      expect(versioned.payload).toBe(full.payload);
      expect(versioned.headers.etag).toBe(full.headers.etag);
      // The application and the shipped nginx catch-all do not harness.compress OpenAPI.
      expect(versioned.headers['content-encoding']).toBeUndefined();
      const conditional = await harness.app.inject({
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
      const full = await harness.app.inject({
        url,
        headers: { authorization },
      });
      expect(full.statusCode).toBe(200);
      for (const ifNoneMatch of [undefined, String(full.headers.etag)]) {
        const headers =
          ifNoneMatch === undefined ? {} : { 'if-none-match': ifNoneMatch };
        const missing = await harness.app.inject({ url, headers });
        expect(missing.statusCode).toBe(401);
        expect(missing.headers['cache-control']).toBe('no-store');
        expect(missing.headers.etag).toBeUndefined();

        for (const refusal of [
          'invalid',
          'disabled',
          'harness.revoked',
          'limited',
        ]) {
          harness.tokenId = `${url}:${ifNoneMatch === undefined ? 'full' : 'conditional'}:${refusal}`;
          harness.invalidToken = refusal === 'invalid';
          harness.status = refusal === 'disabled' ? 'disabled' : 'active';
          harness.revoked = refusal === 'harness.revoked';
          harness.remainingReads =
            refusal === 'limited' ? 0 : Number.POSITIVE_INFINITY;
          const response = await harness.app.inject({
            url,
            headers: { ...headers, authorization },
          });
          expect(response.statusCode).toBe(refusal === 'limited' ? 429 : 401);
          expect(response.headers['cache-control']).toBe('no-store');
          expect(response.headers.etag).toBeUndefined();
        }
        harness.invalidToken = false;
        harness.status = 'active';
        harness.revoked = false;
        harness.remainingReads = Number.POSITIVE_INFINITY;
      }
    },
  );

  it('charges full and conditional reads against the same Bearer budget', async () => {
    harness.remainingReads = 2;
    const headers = { authorization: 'Bearer test.payload.signature' };
    const full = await harness.app.inject({ url: '/openapi.json', headers });
    const conditionalHeaders = {
      ...headers,
      'if-none-match': String(full.headers.etag),
    };
    const conditional = await harness.app.inject({
      url: '/openapi.json',
      headers: conditionalHeaders,
    });
    const limited = await harness.app.inject({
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
    const v1 = await harness.app.inject({ url: '/openapi/v1.json', headers });
    const changed = await harness.app.inject({
      url: '/openapi.json',
      headers: { ...headers, 'if-none-match': String(v1.headers.etag) },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(v1.headers.etag);
    for (const condition of ['*', String(changed.headers.etag)]) {
      const head = await harness.app.inject({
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
    const response = await harness.app.inject({
      method: 'GET',
      url: '/openapi.json',
      headers,
    });
    const versionedResponse = await harness.app.inject({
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
    const v1 = await harness.app.inject({
      method: 'GET',
      url: '/openapi/v1.json',
      headers,
    });
    expect(v1.statusCode).toBe(200);
    expect(v1.json()).toMatchObject({ info: { version: '1.33.0' } });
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
        Array.from({ length: 8 }, () => harness.app.inject({ url, headers })),
      );
      for (const response of responses) {
        expect(response.statusCode).toBe(200);
        expect(response.payload).toBe(expected);
        expect(response.headers.etag).toBe(responses[0]?.headers.etag);
      }
      const head = await harness.app.inject({ method: 'HEAD', url, headers });
      expect(head.statusCode).toBe(200);
      expect(head.payload).toBe('');
      expect(head.headers.etag).toBe(responses[0]?.headers.etag);
    }
  });

  it('serves /docs as HTML that points Scalar at the same-origin spec endpoint', async () => {
    const headers = { authorization: 'Bearer test.payload.signature' };
    const response = await harness.app.inject({
      method: 'GET',
      url: '/docs',
      headers,
    });
    const versionedResponse = await harness.app.inject({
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
    const response = await harness.app.inject({
      method: 'GET',
      url: '/missing',
    });

    expect(response.statusCode).toBe(404);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
  });

  it.each(['/openapi/v3.json', '/openapi/v1', '/openapi/latest.json'])(
    'answers %s, which names no supported major, with 404',
    async (url) => {
      const response = await harness.app.inject({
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
