import {
  type ArgumentsHost,
  type ExecutionContext,
  Logger,
} from '@nestjs/common';
import { firstValueFrom, of } from 'rxjs';

import { AppError } from '@/common/errors/app-error';
import { GRADED_PIPELINE_COMPLETION } from '@/modules/gateway/graded-request/application/graded-pipeline.port';
import { HttpExceptionFilter } from '@/modules/metering/shared/presentation/http-exception.filter';
import {
  addMeteringEvidence,
  openMeteringEvidence,
} from '@/modules/metering/usage-recording/application/metering-evidence';
import type {
  MeteringFinalizeInput,
  MeteringFinalizerPort,
  MeteringWriteResult,
} from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import { SuccessEnvelopeInterceptor } from './success-envelope.interceptor';

function httpContextFor(
  request: Record<string, unknown>,
  response: Record<string, unknown>,
): ArgumentsHost {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as ArgumentsHost;
}

function contextFor(
  request: Record<string, unknown>,
  response: Record<string, unknown>,
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as ExecutionContext;
}

class FakeFinalizer implements MeteringFinalizerPort {
  readonly inputs: MeteringFinalizeInput[] = [];

  async finalize(input: MeteringFinalizeInput): Promise<MeteringWriteResult> {
    this.inputs.push(input);
    return 'landed';
  }

  async recordUndeliveredResponse(): Promise<void> {
    return undefined;
  }
}

function authenticatedRequest(
  quotaTracked = false,
  quotaUnverified = false,
): Record<string, unknown> {
  const request: Record<string, unknown> = {
    id: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
    headers: {},
  };
  openMeteringEvidence(request, {
    operation: 'writing.task1.grade',
    organizationId: 'org_acme',
    apiKeyId: 'ak_backend',
    environment: 'production',
  });
  if (quotaTracked) {
    addMeteringEvidence(request, { quotaTracked: true });
  }
  if (quotaUnverified) {
    addMeteringEvidence(request, { quotaUnverified: true });
  }
  return request;
}

describe('metering request boundary', () => {
  it.each([
    [
      'statement_timeout',
      '57014',
      'canceling statement due to statement timeout',
    ],
    ['lock_timeout', '55P03', 'canceling statement due to lock timeout'],
  ])(
    'maps a Prisma %s error to a retryable database response without logging SQL',
    async (timeout, sqlstate, message) => {
      const finalizer = new FakeFinalizer();
      const request = authenticatedRequest();
      const send = jest.fn<void, [unknown]>();
      const status = jest.fn(() => ({ send }));
      const header = jest.fn();
      const filter = new HttpExceptionFilter(finalizer);
      const context = httpContextFor(request, { status, header });
      const logger = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const error = Object.assign(new Error(message), {
        code: 'P2010',
        meta: {
          code: sqlstate,
          message,
          query: 'UPDATE organizations SET name = $1',
          params: '["secret-sql-param"]',
        },
      });

      try {
        await filter.catch(error, context);

        expect(status).toHaveBeenCalledWith(503);
        expect(header).toHaveBeenCalledWith(
          'Retry-After',
          expect.stringMatching(/^[12]$/) as unknown,
        );
        const responseBody: unknown = send.mock.calls[0]?.[0];
        expect(responseBody).toMatchObject({
          error: {
            code: 'DATABASE_UNAVAILABLE',
            message: 'Database temporarily unavailable',
            retryable: true,
            // The hint is spread over [1 s, 2 s) (#1352).
            retry_after_ms: expect.closeTo(1_499.5, -3) as unknown,
          },
        });
        expect(logger).toHaveBeenCalledWith({
          event: 'postgres_timeout',
          timeout,
        });
        const logged = JSON.stringify(logger.mock.calls);
        expect(logged).not.toContain('UPDATE organizations');
        expect(logged).not.toContain('secret-sql-param');
      } finally {
        logger.mockRestore();
      }
    },
  );

  it('maps an unreachable database to a retryable 503 with Retry-After, without the driver message', async () => {
    const finalizer = new FakeFinalizer();
    const send = jest.fn<void, [unknown]>();
    const status = jest.fn(() => ({ send }));
    const header = jest.fn();
    const filter = new HttpExceptionFilter(finalizer);
    const context = httpContextFor(authenticatedRequest(), { status, header });
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const error = Object.assign(
      new Error("Can't reach database server at db.internal:5432"),
      {
        name: 'PrismaClientKnownRequestError',
        code: 'P1001',
        meta: {
          driverAdapterError: { cause: { kind: 'DatabaseNotReachable' } },
        },
      },
    );

    try {
      await filter.catch(error, context);

      expect(status).toHaveBeenCalledWith(503);
      expect(header).toHaveBeenCalledWith(
        'Retry-After',
        expect.stringMatching(/^[12]$/) as unknown,
      );
      const responseBody: unknown = send.mock.calls[0]?.[0];
      expect(responseBody).toMatchObject({
        error: {
          code: 'DATABASE_UNAVAILABLE',
          retryable: true,
          // The hint is spread over [1 s, 2 s) (#1352).
          retry_after_ms: expect.closeTo(1_499.5, -3) as unknown,
        },
      });
      expect(logger).toHaveBeenCalledWith({ event: 'postgres_unavailable' });
      expect(JSON.stringify(send.mock.calls)).not.toContain('db.internal');
      expect(JSON.stringify(logger.mock.calls)).not.toContain('db.internal');
    } finally {
      logger.mockRestore();
    }
  });

  it('awaits a successful metering write before emitting the public envelope', async () => {
    const finalizer = new FakeFinalizer();
    const request = authenticatedRequest();
    const interceptor = new SuccessEnvelopeInterceptor(finalizer);
    const events: string[] = [];
    const completion = jest.fn(async () => {
      events.push('completion');
    });
    jest.spyOn(finalizer, 'finalize').mockImplementation(async (input) => {
      events.push('metering');
      finalizer.inputs.push(input);
      return 'landed';
    });

    const envelope = await firstValueFrom(
      interceptor.intercept(contextFor(request, { header: () => undefined }), {
        handle: () =>
          of({
            operation: 'writing.task1.grade',
            data: { band: 7 },
            downstreamMs: 80,
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            [GRADED_PIPELINE_COMPLETION]: completion,
          }),
      }),
    );

    expect(events).toEqual(['metering', 'completion']);
    expect(envelope.data).toEqual({ band: 7 });
    expect(envelope.meta).not.toHaveProperty('usage');
    expect(envelope.meta).not.toHaveProperty('models');
    expect(finalizer.inputs).toHaveLength(1);
    expect(finalizer.inputs[0]).toEqual(
      expect.objectContaining({
        requestId: request['id'],
        outcome: 'success',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      }),
    );
  });

  it('records a post-auth error once and leaves the public error unchanged', async () => {
    const finalizer = new FakeFinalizer();
    const request = authenticatedRequest();
    const send = jest.fn<void, [unknown]>();
    const filter = new HttpExceptionFilter(finalizer);
    const context = httpContextFor(request, { status: () => ({ send }) });
    const error = new AppError({
      code: 'AI_SERVICE_TIMEOUT',
      message: 'AI service request timed out',
      retryable: true,
    });

    await filter.catch(error, context);
    await filter.catch(error, context);

    expect(finalizer.inputs).toHaveLength(1);
    expect(finalizer.inputs[0]).toEqual(
      expect.objectContaining({
        outcome: 'downstream_error',
        httpStatus: 504,
        errorCode: 'AI_SERVICE_TIMEOUT',
      }),
    );
    expect(send).toHaveBeenCalledTimes(2);
    const responseBody: unknown = send.mock.calls[0]?.[0];
    expect(responseBody).toMatchObject({
      error: { code: 'AI_SERVICE_TIMEOUT' },
    });
  });

  it('passes quota tracking state to the finalizer', async () => {
    const finalizer = new FakeFinalizer();
    const request = authenticatedRequest(true);
    const interceptor = new SuccessEnvelopeInterceptor(finalizer);

    await firstValueFrom(
      interceptor.intercept(contextFor(request, { header: () => undefined }), {
        handle: () =>
          of({
            operation: 'writing.task1.grade',
            data: { band: 7 },
            downstreamMs: 80,
          }),
      }),
    );

    expect(finalizer.inputs[0]).toEqual(
      expect.objectContaining({ quotaTracked: true }),
    );
  });

  it('passes quota-unverified state through error metering', async () => {
    const finalizer = new FakeFinalizer();
    const request = authenticatedRequest(true, true);
    const filter = new HttpExceptionFilter(finalizer);
    const context = httpContextFor(request, {
      status: () => ({ send: jest.fn() }),
    });

    await filter.catch(
      new AppError({
        code: 'INVALID_REQUEST',
        message: 'Request failed validation',
        retryable: false,
      }),
      context,
    );

    expect(finalizer.inputs[0]).toEqual(
      expect.objectContaining({
        quotaTracked: true,
        quotaUnverified: true,
      }),
    );
  });
});
