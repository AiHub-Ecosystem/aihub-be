import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { registerRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import type { AuthenticatedRequest } from '@/modules/gateway/shared/presentation/authenticated-request';
import { openMeteringEvidence } from '@/modules/metering/public/metering-evidence';
import { createGradedPipelineContext } from './graded-pipeline-context';

function registerGradedRoute(
  app: FastifyInstance,
  completion: () => Promise<void>,
  respond: () => unknown,
): void {
  app.post(
    OPERATION_CATALOG['writing.task1.grade'].path,
    async (request, reply) => {
      Object.assign(request, {
        aihubAuth: {
          organizationId: 'org_acme',
          apiKeyId: 'ak_acme',
          environment: 'production',
          scopes: ['writing.grade'],
          rateLimitRpm: 60,
          maxConcurrent: 2,
          monthlyRequestQuota: 10,
          hardStopOnQuota: true,
          allowedEnvironments: ['production'],
        },
        aihubIdentity: {
          userId: 'user_acme',
          organizationId: 'org_acme',
          scopes: [],
          mode: 'declared_id',
        },
      });
      openMeteringEvidence(request, {
        operation: 'writing.task1.grade',
        organizationId: 'org_acme',
        apiKeyId: 'ak_acme',
        environment: 'production',
      });
      const context = createGradedPipelineContext(
        request as AuthenticatedRequest,
        reply,
        'writing.task1.grade',
        async () => ({
          input: {
            question: 'Describe the chart.',
            chart_type: 'Line Graph',
            essay: 'A clear response.',
            image_url: 'https://example.com/chart.png',
          },
        }),
      );
      context.registerResponseCompletion(completion);
      return respond();
    },
  );
}

describe('createGradedPipelineContext', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  it('fails closed when the catalog operation does not match the route', () => {
    const request = {
      routeOptions: { url: '/v1/unrelated' },
    } as unknown as AuthenticatedRequest;

    expect(() =>
      createGradedPipelineContext(
        request,
        {} as FastifyReply,
        'writing.task1.grade',
        async () => ({ input: {} as never }),
      ),
    ).toThrow('Graded admission is not wired for this route');
  });

  it('accepts the embed-sessions route hosting the practice-session create operation', () => {
    const request = {
      routeOptions: { url: '/v2/ielts/writing/embed-sessions' },
    } as unknown as AuthenticatedRequest;
    openMeteringEvidence(request, {
      operation: 'writing.v2.practice-sessions.micro-exercises.create',
      organizationId: 'org_acme',
      apiKeyId: 'ak_acme',
      environment: 'sandbox',
    });

    // The pair is accepted, but the context also requires a request lifecycle.
    // This test proves the pair check passes; the lifecycle check is separate.
    expect(() =>
      createGradedPipelineContext(
        request,
        {} as FastifyReply,
        'writing.v2.practice-sessions.micro-exercises.create',
        async () => ({ input: {} as never }),
      ),
    ).toThrow('request lifecycle state is missing');
  });

  it('refuses the embed-sessions route hosting another operation', () => {
    const request = {
      routeOptions: { url: '/v2/ielts/writing/embed-sessions' },
    } as unknown as AuthenticatedRequest;
    openMeteringEvidence(request, {
      operation: 'writing.task1.grade',
      organizationId: 'org_acme',
      apiKeyId: 'ak_acme',
      environment: 'sandbox',
    });

    expect(() =>
      createGradedPipelineContext(
        request,
        {} as FastifyReply,
        'writing.task1.grade',
        async () => ({ input: {} as never }),
      ),
    ).toThrow('Graded admission is not wired for this route');
  });

  it('refuses another route hosting the practice-session create operation', () => {
    const request = {
      routeOptions: { url: '/v1/unrelated' },
    } as unknown as AuthenticatedRequest;
    openMeteringEvidence(request, {
      operation: 'writing.v2.practice-sessions.micro-exercises.create',
      organizationId: 'org_acme',
      apiKeyId: 'ak_acme',
      environment: 'sandbox',
    });

    expect(() =>
      createGradedPipelineContext(
        request,
        {} as FastifyReply,
        'writing.v2.practice-sessions.micro-exercises.create',
        async () => ({ input: {} as never }),
      ),
    ).toThrow('Graded admission is not wired for this route');
  });

  it('accepts the embed session grades route hosting stored exercise grading', () => {
    const request = {
      routeOptions: { url: '/embed/writing-micro/v1/session/grades' },
    } as unknown as AuthenticatedRequest;
    openMeteringEvidence(request, {
      operation: 'writing.practiceExercises.grades.create',
      organizationId: 'org_acme',
      apiKeyId: 'ak_acme',
      environment: 'sandbox',
    });

    expect(() =>
      createGradedPipelineContext(
        request,
        {} as FastifyReply,
        'writing.practiceExercises.grades.create',
        async () => ({ input: {} as never }),
      ),
    ).toThrow('request lifecycle state is missing');
  });

  it('refuses the embed session grades route hosting another operation', () => {
    const request = {
      routeOptions: { url: '/embed/writing-micro/v1/session/grades' },
    } as unknown as AuthenticatedRequest;
    openMeteringEvidence(request, {
      operation: 'writing.task1.grade',
      organizationId: 'org_acme',
      apiKeyId: 'ak_acme',
      environment: 'sandbox',
    });

    expect(() =>
      createGradedPipelineContext(
        request,
        {} as FastifyReply,
        'writing.task1.grade',
        async () => ({ input: {} as never }),
      ),
    ).toThrow('Graded admission is not wired for this route');
  });

  it('uses an explicit idempotencyKey option instead of the raw header', async () => {
    app = Fastify();
    registerRequestLifecycle(app);
    let capturedKey: string | undefined;
    app.post(
      '/embed/writing-micro/v1/session/grades',
      async (request, reply) => {
        Object.assign(request, {
          aihubAuth: {
            organizationId: 'org_acme',
            apiKeyId: 'ak_acme',
            environment: 'sandbox',
            scopes: ['writing.exercise'],
            rateLimitRpm: 60,
            maxConcurrent: 2,
            monthlyRequestQuota: 10,
            hardStopOnQuota: true,
            allowedEnvironments: ['sandbox'],
          },
          aihubIdentity: {
            userId: 'user_acme',
            organizationId: 'org_acme',
            scopes: [],
            mode: 'declared_id',
          },
        });
        openMeteringEvidence(request, {
          operation: 'writing.practiceExercises.grades.create',
          organizationId: 'org_acme',
          apiKeyId: 'ak_acme',
          environment: 'sandbox',
        });
        const context = createGradedPipelineContext(
          request as AuthenticatedRequest,
          reply,
          'writing.practiceExercises.grades.create',
          async () => ({ input: {} as never }),
          undefined,
          undefined,
          { idempotencyKey: 'embed:ex-1:scoped-digest' },
        );
        capturedKey = context.idempotencyKey;
        context.dispose();
        return { ok: true };
      },
    );

    const response = await app.inject({
      method: 'POST',
      url: '/embed/writing-micro/v1/session/grades',
      headers: { 'idempotency-key': 'raw-browser-key' },
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    expect(capturedKey).toBe('embed:ex-1:scoped-digest');
  });

  it('fails closed when the route has no graded metering evidence', () => {
    const request = {
      routeOptions: { url: '/v1/ielts/writing/task1/grade' },
    } as unknown as AuthenticatedRequest;

    expect(() =>
      createGradedPipelineContext(
        request,
        {} as FastifyReply,
        'writing.task1.grade',
        async () => ({ input: {} as never }),
      ),
    ).toThrow('Graded admission is not wired for this route');
  });

  it('completes the registered callback when a response finishes without the interceptor', async () => {
    const completion = jest.fn(async () => undefined);
    app = Fastify();
    registerRequestLifecycle(app);
    registerGradedRoute(app, completion, async () => ({ ok: true }));

    const response = await app.inject({
      method: 'POST',
      url: OPERATION_CATALOG['writing.task1.grade'].path,
      payload: {},
    });

    expect(response.statusCode).toBe(200);
    expect(completion).toHaveBeenCalledTimes(1);
  });

  it('completes the registered callback when response handling throws after engine work', async () => {
    const completion = jest.fn(async () => undefined);
    app = Fastify();
    registerRequestLifecycle(app);
    registerGradedRoute(app, completion, async () => {
      throw new Error('post-engine response failure');
    });

    const response = await app.inject({
      method: 'POST',
      url: OPERATION_CATALOG['writing.task1.grade'].path,
      payload: {},
    });

    expect(response.statusCode).toBe(500);
    expect(completion).toHaveBeenCalledTimes(1);
  });
});
