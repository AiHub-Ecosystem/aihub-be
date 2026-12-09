import {
  ORGANIZATION_INVITATION_PATH,
  type OpenApiDocument,
  type OpenApiPathItem,
  SPEAKING_QUESTIONS_PATH,
  build,
} from '../../../test/support/openapi/build-openapi-document.spec-support';
import { buildOpenApiDocument } from './build-openapi-document';
describe('buildOpenApiDocument', () => {
  it('declares the organization API key as a security scheme, not a bare header parameter', () => {
    const doc = build();

    expect(doc.components.securitySchemes['ApiKeyAuth']).toMatchObject({
      type: 'apiKey',
      in: 'header',
      name: 'X-API-Key',
    });
    expect(doc.security).toEqual([{ ApiKeyAuth: [] }]);
    expect(doc.components.securitySchemes['BearerAuth']).toMatchObject({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
  });

  it('documents every error code actually reachable in the current runtime', () => {
    const doc = build();
    const operation = doc.paths['/v1/ielts/writing/task1/grade']?.post;

    expect(Object.keys(operation?.responses ?? {}).sort()).toEqual(
      [
        '200',
        '409',
        '400',
        '401',
        '403',
        '404',
        '413',
        '429',
        '500',
        '502',
        '503',
        '504',
      ].sort(),
    );
    expect(doc.components.responses['Error503']).toBeDefined();
    expect(doc.components.responses['Error404']).toBeDefined();
    expect(doc.components.responses['Error409']).toBeDefined();
    expect(JSON.stringify(doc.components.responses['Error404'])).toContain(
      'NOT_FOUND',
    );
    expect(JSON.stringify(doc.components.responses['Error429'])).toContain(
      'CONCURRENCY_LIMIT',
    );
    expect(JSON.stringify(doc.components.responses['Error403'])).not.toContain(
      'IDENTITY_CONFIG_REQUIRED',
    );
  });

  // Registration has a 503 for bounded Argon2 admission. Email delivery is
  // still outside the request after the outbox change (ADR-0074); the only
  // email 503 is the backlog refusal, taken before anything is written.
  it('publishes Argon2 capacity and the backlog refusal without reviving request-time email failures', () => {
    const doc = build();

    expect(JSON.stringify(doc)).not.toContain(
      'AUTH_EMAIL_DELIVERY_UNAVAILABLE',
    );
    expect(
      JSON.stringify(doc.paths['/v1/auth/register']?.post?.responses['503']),
    ).toContain('Error503');
    for (const path of [
      ORGANIZATION_INVITATION_PATH,
      '/v1/auth/resend-verification',
      '/v1/auth/forgot-password',
    ]) {
      expect(doc.paths[path]?.post?.responses['503']).toBeDefined();
    }
    expect(JSON.stringify(doc.components.responses['Error503'])).toContain(
      'EMAIL_DELIVERY_BACKLOGGED',
    );
  });

  it('documents stable retry fields on every error response', () => {
    const doc = build();
    const response = doc.components.responses['Error429'];

    expect(response).toMatchObject({
      content: {
        'application/json': {
          schema: {
            properties: {
              error: {
                properties: {
                  retryable: { type: 'boolean' },
                  retry_after_ms: { type: 'integer', minimum: 0 },
                },
              },
            },
          },
        },
      },
    });

    const schema = response as {
      readonly content: {
        readonly 'application/json': {
          readonly schema: {
            readonly properties: {
              readonly error: {
                readonly required: readonly string[];
              };
            };
          };
        };
      };
    };
    expect(
      schema.content['application/json'].schema.properties.error.required,
    ).toEqual(
      expect.arrayContaining(['code', 'message', 'request_id', 'retryable']),
    );
    expect(
      schema.content['application/json'].schema.properties.error.required,
    ).not.toContain('retry_after_ms');
  });

  it('documents the replay marker on required idempotent success responses', () => {
    const operation = build().paths['/v1/ielts/writing/task1/grade']?.post;
    const success = operation?.responses['200'] as {
      readonly headers?: Record<string, unknown>;
    };

    expect(success.headers?.['Idempotent-Replay']).toMatchObject({
      schema: { type: 'string', enum: ['true'] },
    });
  });

  it('does not advertise idempotency conflicts for operations catalogued as none', () => {
    const operation = build().paths['/v1/ielts/speaking/grading']?.post;

    expect(operation?.responses['409']).toBeUndefined();
  });

  it('documents the unauthenticated Speaking questions route as implemented', () => {
    const operation = build().paths[SPEAKING_QUESTIONS_PATH]?.get;
    const partParameter = operation?.parameters.find(
      (parameter) => parameter['name'] === 'part',
    );
    const success = operation?.responses['200'] as {
      readonly headers?: Record<string, unknown>;
      readonly content?: Record<string, { readonly schema: unknown }>;
    };
    const responseSchema = JSON.stringify(
      success?.content?.['application/json']?.schema,
    );

    expect(operation).toMatchObject({
      operationId: 'speaking.questions',
      security: [],
    });
    expect(partParameter).toMatchObject({
      name: 'part',
      in: 'query',
      required: false,
    });
    expect(JSON.stringify(partParameter?.['schema'])).toContain('"1"');
    expect(JSON.stringify(partParameter?.['schema'])).toContain('"2"');
    expect(JSON.stringify(partParameter?.['schema'])).toContain('"3"');
    expect(responseSchema).toContain('"part"');
    expect(responseSchema).toContain('"questions"');
    expect(responseSchema).toContain('"question_id"');
    expect(responseSchema).toContain('"prompt_text"');
    expect(responseSchema).toContain('"audio_url"');
    expect(responseSchema).toContain('"request_id"');
    expect(responseSchema).toContain('"speaking.questions"');
    expect(responseSchema).not.toContain('"timing"');
    expect(success?.headers?.['Cache-Control']).toBeDefined();
    expect(operation?.responses['400']).toBeDefined();
    expect(operation?.responses['500']).toBeDefined();
  });

  it('documents Speaking Audio intent ownership, direct upload, refresh, and completion', () => {
    const paths = build().paths;
    const create = paths['/v1/speaking/audio/uploads']?.post;
    const refresh =
      paths['/v1/speaking/audio/uploads/{asset_id}/refresh']?.post;
    const complete =
      paths['/v1/speaking/audio/uploads/{asset_id}/complete']?.post;

    expect(create).toMatchObject({
      operationId: 'speaking.audioUploads.create',
      security: [{ ApiKeyAuth: [] }],
      'x-identity-scope': 'user',
      'x-required-scope': 'speaking.grade',
    });
    expect(create?.parameters).toContainEqual({
      $ref: '#/components/parameters/OptionalUserIdentity',
    });
    expect(create?.description).toContain('five-minute');
    expect(create?.responses['201']?.headers?.['Cache-Control']).toBeDefined();
    expect(create?.responses['503']).toBeDefined();

    expect(refresh).toMatchObject({
      operationId: 'speaking.audioUploads.refresh',
      security: [{ ApiKeyAuth: [] }],
      'x-required-scope': 'speaking.grade',
    });
    expect(refresh?.parameters).toContainEqual(
      expect.objectContaining({ name: 'asset_id', in: 'path', required: true }),
    );
    expect(refresh?.responses['200']).toBeDefined();
    expect(refresh?.responses['404']).toBeDefined();

    expect(complete).toMatchObject({
      operationId: 'speaking.audioUploads.complete',
      security: [{ ApiKeyAuth: [] }],
      'x-required-scope': 'speaking.grade',
    });
    expect(complete?.responses['201']).toBeDefined();
    expect(complete?.responses['200']).toBeDefined();
    expect(complete?.description).toContain('30 days');
  });

  it('documents every GET route HEAD variant without a response body', () => {
    const paths = build().paths;

    for (const pathItem of Object.values(paths)) {
      if (pathItem?.get === undefined) {
        continue;
      }

      const head = pathItem.head;
      expect(head).toMatchObject({
        operationId: `${pathItem.get.operationId}.head`,
        security: pathItem.get.security,
      });

      for (const response of Object.values(head?.responses ?? {})) {
        expect(response).not.toHaveProperty('content');
      }
    }
  });

  it('takes the document version from the major rather than hardcoding one', () => {
    expect(
      (
        buildOpenApiDocument({
          major: 1,
          contractVersion: '1.9.9',
          status: 'supported',
          releasedAt: '2026-10-27',
        }) as OpenApiDocument
      ).info.version,
    ).toBe('1.9.9');
  });
  it('matches path template placeholders to declared path parameters case-sensitively', () => {
    const doc = build();
    const methods: readonly (keyof OpenApiPathItem)[] = [
      'get',
      'head',
      'put',
      'post',
      'patch',
      'delete',
    ];

    for (const [pathKey, pathItem] of Object.entries(doc.paths)) {
      const templateParams = [...pathKey.matchAll(/\{([^}]+)\}/g)].map(
        (m) => m[1] ?? '',
      );

      for (const method of methods) {
        const operation = pathItem[method];
        if (operation === undefined) continue;
        const pathParams = operation.parameters
          .filter(
            (param) =>
              param['in'] === 'path' && typeof param['name'] === 'string',
          )
          .map((param) => String(param['name']));

        expect([...pathParams].sort((a, b) => a.localeCompare(b))).toEqual(
          [...templateParams].sort((a, b) => a.localeCompare(b)),
        );
      }
    }
  });
});
