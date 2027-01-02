import { findPublicApiMajor } from '@/catalog/majors/public-api-majors';
import {
  OPERATION_CATALOG,
  type OperationDef,
} from '@/catalog/operations/operation-catalog';
import { toOpenApiPath } from '@/openapi/shared/openapi-path';
import {
  type OpenApiDocument,
  type OpenApiOperation,
  type OpenApiPathItem,
  V1_OPERATION_IDS,
  V2_OPERATION_IDS,
  V2_PUBLIC_ROUTES,
  build,
} from '../../../test/support/openapi/build-openapi-document.spec-support';
import { buildOpenApiDocument } from './build-openapi-document';
describe('buildOpenApiDocument', () => {
  it('uses the exact public path the catalog declares, with no duplicated version prefix', () => {
    const doc = build();

    for (const operationId of V1_OPERATION_IDS) {
      const catalogued = OPERATION_CATALOG[operationId];
      const pathItem = doc.paths[catalogued.path];

      expect(pathItem).toBeDefined();
      expect(pathItem?.post?.operationId).toBe(operationId);
      expect(catalogued.path).toMatch(/^\/v1\//);
      expect(catalogued.path).not.toMatch(/^\/v1\/v1\//);
    }
  });

  it('documents each /v2 registry route with its identity scope, security and no-store', () => {
    const doc = buildOpenApiDocument(findPublicApiMajor(2)) as OpenApiDocument;

    expect(V2_PUBLIC_ROUTES.length).toBeGreaterThan(0);
    for (const [, route] of V2_PUBLIC_ROUTES) {
      const operation = doc.paths[toOpenApiPath(route.path)]?.[
        route.method.toLowerCase() as keyof OpenApiPathItem
      ] as (OpenApiOperation & Record<string, unknown>) | undefined;

      expect(operation).toBeDefined();
      expect(operation?.['x-identity-scope'] ?? null).toBe(
        route.publishedIdentityScope,
      );
      expect(operation?.security).toBeDefined();
      expect(
        operation?.responses[String(route.successStatus)]?.headers?.[
          'Cache-Control'
        ]?.schema,
      ).toEqual(
        route.cacheControl?.value
          ? { type: 'string', enum: [route.cacheControl.value] }
          : undefined,
      );
    }
  });

  it('documents each /v2 operation at its catalog path with its own method', () => {
    const major = findPublicApiMajor(2);
    expect(major).toBeDefined();
    const doc = buildOpenApiDocument(major) as OpenApiDocument;

    expect(V2_OPERATION_IDS).toHaveLength(15);
    for (const operationId of V2_OPERATION_IDS) {
      const catalogued: OperationDef = OPERATION_CATALOG[operationId];
      const pathItem = doc.paths[catalogued.path];
      const operation =
        catalogued.method === 'GET' ? pathItem?.get : pathItem?.post;

      expect(operation?.operationId).toBe(operationId);
      expect(
        operation?.parameters.map((parameter) => parameter['$ref']),
      ).toContain('#/components/parameters/CorrelationId');
      // A GET carries no body; a POST must.
      expect(operation?.requestBody === undefined).toBe(
        catalogued.method === 'GET',
      );
    }
    expect(
      Object.keys(doc.paths).filter((path) => !path.startsWith('/v2/')),
    ).toEqual([]);
  });

  it('documents the practice-session UUID and its operation-specific conflict', () => {
    const doc = buildOpenApiDocument(findPublicApiMajor(2)) as OpenApiDocument;
    const route =
      doc.paths[
        '/v2/ielts/writing/practice-sessions/{session_id}/micro-exercises'
      ]?.post;

    expect(route?.parameters).toContainEqual({
      name: 'session_id',
      in: 'path',
      required: true,
      schema:
        OPERATION_CATALOG['writing.v2.practice-sessions.micro-exercises.create']
          .pathParamsSchema.properties.session_id,
    });
    expect(route?.responses['409']).toHaveProperty(
      'description',
      'IDEMPOTENCY_CONFLICT | WRITING_SESSION_CONFLICT | WRITING_GENERATION_IN_PROGRESS | WRITING_SESSION_RESTART_REQUIRED',
    );
    expect(JSON.stringify(doc.components.responses['Error409'])).not.toContain(
      'WRITING_SESSION_CONFLICT',
    );
  });

  it('embeds the exact request and response schema objects from the catalog', () => {
    const doc = build();
    const operation = doc.paths['/v1/ielts/writing/task1/grade']?.post;
    const catalogued = OPERATION_CATALOG['writing.task1.grade'];

    expect(operation?.requestBody?.content['application/json']?.schema).toBe(
      catalogued.requestSchema,
    );
  });

  it('carries the required scope, identity scope, and idempotency mode as vendor extensions', () => {
    const doc = build();
    const operation = doc.paths['/v1/ielts/writing/task1/grade']?.post;

    expect(operation?.['x-required-scope']).toBe('writing.grade');
    expect(operation?.['x-identity-scope']).toBe('user');
    expect(operation?.['x-idempotency']).toBe('required');
  });

  it('publishes the alternate scopes accepted by Writing chart uploads', () => {
    const doc = build();
    const operation = doc.paths['/v1/ielts/writing/task1/chart-uploads']?.post;

    expect(operation?.['x-required-scope']).toBe('writing.grade');
    expect(operation?.['x-accepted-scopes']).toEqual([
      'writing.grade',
      'writing.exercise',
    ]);
  });

  it('documents an ignored Idempotency-Key parameter for an operation catalogued as none', () => {
    const doc = build();
    const operation = doc.paths['/v1/ielts/speaking/grading']?.post;
    const names = operation?.parameters.map(
      (parameter) => parameter['name'] ?? parameter['$ref'],
    );

    expect(names).toContain('Idempotency-Key');
    const idempotencyKey = operation?.parameters.find(
      (parameter) => parameter['name'] === 'Idempotency-Key',
    );
    expect(idempotencyKey).toMatchObject({ required: false });
    if (typeof idempotencyKey?.['description'] !== 'string') {
      throw new Error('Speaking Idempotency-Key has no description');
    }
    expect(idempotencyKey['description']).toContain('Ignored');
  });

  it('marks Idempotency-Key required for grading operations', () => {
    const doc = build();
    const required = doc.paths[
      '/v1/ielts/writing/task1/grade'
    ]?.post?.parameters.find(
      (parameter) => parameter['name'] === 'Idempotency-Key',
    );
    const none = doc.paths['/v1/ielts/speaking/grading']?.post?.parameters.find(
      (parameter) => parameter['name'] === 'Idempotency-Key',
    );

    expect(required?.['required']).toBe(true);
    expect(none?.['required']).toBe(false);
  });

  it('references the correlation id header on every operation', () => {
    const doc = build();

    for (const operationId of V1_OPERATION_IDS) {
      const path = OPERATION_CATALOG[operationId].path;
      const refs = doc.paths[path]?.post?.parameters.map(
        (parameter) => parameter['$ref'],
      );

      expect(refs).toContain('#/components/parameters/CorrelationId');
    }
  });

  it('documents generated user identities on eligible start routes in both majors', () => {
    const v1 = build();
    const v2 = buildOpenApiDocument(findPublicApiMajor(2)) as OpenApiDocument;

    for (const [doc, path, status] of [
      [v1, '/v1/ielts/writing/task1/grade', '200'],
      [v1, '/v1/ielts/writing/task1/chart-uploads', '201'],
      [v1, '/v1/speaking/audio/uploads', '201'],
      [v1, '/v1/ielts/speaking/grading-json', '200'],
      [v2, '/v2/ielts/writing/micro-exercises/grade', '200'],
      [v2, '/v2/ielts/speaking/questions/grade', '200'],
    ] as const) {
      const operation = doc.paths[path]?.post;
      expect(operation?.parameters).toContainEqual({
        $ref: '#/components/parameters/OptionalUserIdentity',
      });
      expect(
        operation?.responses[status]?.headers?.['X-User-Identity'],
      ).toMatchObject({
        schema: { type: 'string' },
      });
      expect(doc.components.parameters['OptionalUserIdentity']).toMatchObject({
        name: 'X-User-Identity',
        in: 'header',
        required: false,
      });
    }

    for (const operation of [
      v1.paths['/v1/speaking/audio/uploads/{asset_id}/complete']?.post,
      v2.paths['/v2/ielts/speaking/grading-jobs']?.post,
      v2.paths['/v2/ielts/speaking/responses/{response_id}']?.get,
    ]) {
      expect(operation?.parameters).toContainEqual({
        $ref: '#/components/parameters/UserIdentity',
      });
      expect(
        operation?.responses['200']?.headers?.['X-User-Identity'],
      ).toBeUndefined();
    }
    expect(v2.components.parameters['UserIdentity']).toMatchObject({
      name: 'X-User-Identity',
      in: 'header',
      required: true,
    });
  });

  it('keeps a route retired before its major in the document as a deprecated 410', () => {
    const v1 = build();

    for (const path of [
      '/v1/ielts/speaking/grading',
      '/v1/ielts/speaking/grading-json',
    ]) {
      const operation = v1.paths[path]?.post;
      expect(operation).toMatchObject({ deprecated: true });
      expect(operation?.description).toContain('API_VERSION_RETIRED');
      expect(operation?.responses).toHaveProperty('410');
    }
    expect(v1.paths['/v1/ielts/writing/task1/grade']?.post).not.toHaveProperty(
      'deprecated',
    );
  });

  it('documents Progress Insights query parameters, required user identity, no-store, and omits HEAD', () => {
    const v2 = buildOpenApiDocument(findPublicApiMajor(2)) as OpenApiDocument;
    const pathItem = v2.paths['/v2/ielts/writing/progress-insights'];
    const operation = pathItem?.get;

    const serialized = JSON.parse(
      JSON.stringify(operation),
    ) as OpenApiOperation;
    expect(pathItem?.head).toBeUndefined();
    expect(serialized['x-required-scope']).toBe('writing.progress');
    expect(serialized['x-idempotency']).toBe('none');
    expect(serialized.parameters).toContainEqual({
      $ref: '#/components/parameters/UserIdentity',
    });
    expect(serialized.parameters).toContainEqual({
      name: 'task_type',
      in: 'query',
      required: false,
      schema: {
        anyOf: [
          { const: 'task_1', type: 'string' },
          { const: 'task_2', type: 'string' },
        ],
      },
    });
    expect(serialized.parameters).toContainEqual({
      name: 'limit',
      in: 'query',
      required: false,
      schema: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        default: 20,
        description:
          'Maximum number of graded essays included in the timeline (1 to 50).',
      },
    });
    expect(
      serialized.responses['200']?.headers?.['Cache-Control']?.schema,
    ).toEqual({ type: 'string', enum: ['no-store'] });
  });
});
