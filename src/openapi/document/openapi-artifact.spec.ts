import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PUBLIC_API_MAJORS } from '@/catalog/majors/public-api-majors';
import { routeCompatibilityMatrix } from '@/catalog/route-compatibility';
import { publicApiMajorV1 } from '../../../test/support/catalog/public-api-major-v1';
import { buildOpenApiDocument } from './build-openapi-document';

const REPO_ROOT = join(__dirname, '../../..');
const SPEC_PATH = join(REPO_ROOT, 'openapi.json');
const V1_SPEC_PATH = join(REPO_ROOT, 'openapi/v1.json');
const V2_SPEC_PATH = join(REPO_ROOT, 'openapi/v2.json');
const MAJORS_PATH = join(REPO_ROOT, 'openapi/majors.json');
const ROUTE_COMPATIBILITY_PATH = join(
  REPO_ROOT,
  'openapi/route-compatibility.json',
);

// The assertions below name /v1 routes, so they read the /v1 contract.
function committedDocument(): unknown {
  return JSON.parse(readFileSync(V1_SPEC_PATH, 'utf8'));
}

describe('committed openapi.json', () => {
  it('matches what the generator produces right now — catches "changed a schema, forgot to regenerate"', () => {
    const fresh: unknown = JSON.parse(JSON.stringify(buildOpenApiDocument()));
    const freshV1: unknown = JSON.parse(
      JSON.stringify(buildOpenApiDocument(publicApiMajorV1())),
    );

    // /openapi.json is the alias of the newest major.
    expect(JSON.parse(readFileSync(SPEC_PATH, 'utf8'))).toEqual(fresh);
    expect(JSON.parse(readFileSync(V2_SPEC_PATH, 'utf8'))).toEqual(fresh);
    expect(committedDocument()).toEqual(freshV1);
  });

  it('keeps openapi/majors.json, the release gate input, equal to the major registry', () => {
    expect(JSON.parse(readFileSync(MAJORS_PATH, 'utf8'))).toEqual(
      JSON.parse(JSON.stringify(PUBLIC_API_MAJORS)),
    );
  });

  it('keeps the generated route compatibility matrix equal to the catalogs', () => {
    expect(JSON.parse(readFileSync(ROUTE_COMPATIBILITY_PATH, 'utf8'))).toEqual(
      JSON.parse(JSON.stringify(routeCompatibilityMatrix())),
    );
  });

  it('publishes the owner-only identity configuration read and both data shapes', () => {
    const document = committedDocument() as {
      paths: Record<string, unknown>;
    };
    const path = document.paths[
      '/v1/organizations/{organization_id}/identity-config'
    ] as {
      get?: {
        operationId?: string;
        description?: string;
        security?: unknown[];
        responses?: Record<string, unknown>;
      };
    };

    expect(path.get).toMatchObject({
      operationId: 'organizations.identityConfig.read',
      security: [{ BearerAuth: [] }],
    });
    expect(path.get?.description).toContain('active owner');

    const successResponse = JSON.stringify(path.get?.responses?.['200']);
    expect(successResponse).toContain('"const":true');
    expect(successResponse).toContain('"const":false');
  });

  it('publishes the owner identity configuration PUT and safe retry errors', () => {
    const document = committedDocument() as {
      paths: Record<string, unknown>;
      components: { responses: Record<string, unknown> };
    };
    const path = document.paths[
      '/v1/organizations/{organization_id}/identity-config'
    ] as {
      put?: {
        operationId?: string;
        security?: unknown[];
        requestBody?: unknown;
        responses?: Record<string, unknown>;
      };
    };

    expect(path.put).toMatchObject({
      operationId: 'organizations.identityConfig.set',
      security: [{ BearerAuth: [] }],
    });
    expect(JSON.stringify(path.put?.requestBody)).toContain('jwks_url');
    expect(path.put?.responses?.['409']).toBeDefined();
    expect(path.put?.responses?.['503']).toBeDefined();
    expect(JSON.stringify(document.components.responses['Error400'])).toContain(
      'IDENTITY_JWKS_URL_UNSAFE',
    );
    expect(JSON.stringify(document.components.responses['Error400'])).toContain(
      'IDENTITY_JWKS_INVALID',
    );
    expect(JSON.stringify(document.components.responses['Error503'])).toContain(
      'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
    );
  });

  it('publishes the Speaking grading upload byte limit on the request file', () => {
    const document = committedDocument() as {
      paths: Record<string, unknown>;
    };
    const operation = document.paths['/v1/ielts/speaking/grading'] as {
      post?: {
        requestBody?: {
          content?: {
            'multipart/form-data'?: {
              schema?: {
                properties?: { audio?: Record<string, unknown> };
              };
            };
          };
        };
      };
    };

    expect(
      operation.post?.requestBody?.content?.['multipart/form-data']?.schema
        ?.properties?.audio,
    ).toMatchObject({
      format: 'binary',
      'x-max-bytes': 25 * 1024 * 1024,
    });
  });

  it('publishes the roster saved-state boolean without identity configuration material', () => {
    const document = committedDocument() as {
      paths: Record<string, unknown>;
    };
    const path = document.paths['/v1/organizations/me/members'] as {
      get?: { description?: string; responses?: Record<string, unknown> };
    };
    const success = JSON.stringify(path.get?.responses?.['200']);

    expect(path.get?.description).toContain('JWKS source is not probed');
    expect(success).toContain('identity_configured');
    expect(success).not.toContain('jwks_url');
    expect(success).not.toContain('public_keys_jwks');
  });

  it('keeps infrastructure health endpoints out of the public API document', () => {
    const document = committedDocument() as {
      paths: Record<string, unknown>;
    };

    expect(document.paths).not.toHaveProperty('/health');
    expect(document.paths).not.toHaveProperty('/ready');
  });

  // OpenAPI 3.1 validity itself is checked by `scripts/checks/validate-openapi.mjs`
  // (wired into `bun run verify`), not here: the validator package is ESM-only
  // and Jest's CommonJS transform pipeline cannot load it, even via a
  // dynamic import — the failure surfaces one module down, inside the
  // package's own `import` statements, which Jest still has to parse.
});
