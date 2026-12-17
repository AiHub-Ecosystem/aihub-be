import {
  type ArgumentsHost,
  HttpException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import type { PublicApiMajorDef } from '@/catalog/majors/public-api-majors';
import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { AppError } from '@/common/errors/app-error';
import type {
  UnexpectedFaultCapturePort,
  UnexpectedFaultInput,
} from '@/common/observability/errors/unexpected-fault-capture.port';
import { retiredPublicApiMajor } from '@/modules/metering/public-api-usage/presentation/retired-public-api-major';
import { HttpExceptionFilter } from './http-exception.filter';

interface Caught {
  readonly header: string | undefined;
  readonly headers: ReadonlyMap<string, string>;
  readonly body: unknown;
  readonly status: jest.Mock;
  readonly finalize: jest.Mock;
}

async function catchException(
  exception: unknown,
  url = '/v1/auth/login',
  retiredMajor: (
    method: string,
    url: string,
  ) => ReturnType<typeof retiredPublicApiMajor> = retiredPublicApiMajor,
  requestId = 'invalid-request-id',
  withEvidence = false,
  faultCapture?: UnexpectedFaultCapturePort,
): Promise<Caught> {
  const request = {
    id: requestId,
    method: 'POST',
    url,
    routeOptions: { url },
    raw: {},
    ...(withEvidence
      ? {
          aihubMetering: {
            operation: 'writing.task1.grade',
            organizationId: 'org_test',
            apiKeyId: 'ak_test',
            environment: 'production',
            settled: false,
          },
        }
      : {}),
  } as unknown as FastifyRequest;
  const headers = new Map<string, string>();
  const status = jest.fn(function (this: unknown) {
    return this;
  });
  const send = jest.fn<void, [unknown]>();
  const response = {
    header(name: string, value: string) {
      headers.set(name, value);
      return this;
    },
    status,
    send,
    elapsedTime: 0,
  } as unknown as FastifyReply;
  const host = {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as unknown as ArgumentsHost;
  const finalize = jest.fn().mockResolvedValue(undefined);
  const filter = new HttpExceptionFilter(
    {
      finalize,
      recordUndeliveredResponse: async () => undefined,
    },
    retiredMajor,
    faultCapture,
  );

  await filter.catch(exception, host);

  return {
    header: headers.get('Retry-After'),
    headers,
    body: send.mock.calls[0]?.[0],
    status,
    finalize,
  };
}

function catchRetryHint(retryAfterMs: number): Promise<Caught> {
  return catchException(
    new AppError({
      code: 'AUTH_ARGON2_CAPACITY',
      message: 'Authentication capacity is temporarily unavailable',
      retryable: true,
      retryAfterMs,
    }),
  );
}

describe('HttpExceptionFilter', () => {
  it('does not classify a local suspension refusal as downstream failure', async () => {
    const { finalize } = await catchException(
      new AppError({
        code: 'AI_SERVICE_UNAVAILABLE',
        message: 'AI service is temporarily unavailable',
        retryable: true,
        localRefusal: true,
      }),
      '/v1/auth/login',
      retiredPublicApiMajor,
      'req_01J00000000000000000000000',
      true,
    );

    expect(finalize).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'client_error',
        errorCode: 'AI_SERVICE_UNAVAILABLE',
      }),
    );
  });

  it('emits Retry-After for retryable Argon2 capacity refusals', async () => {
    const { header, body, status } = await catchRetryHint(1000);

    expect(header).toBe('1');
    expect(status).toHaveBeenCalledWith(503);
    expect(body).toMatchObject({
      error: {
        code: 'AUTH_ARGON2_CAPACITY',
        retryable: true,
        retry_after_ms: 1000,
      },
    });
  });

  it('rounds a valid hint up to whole seconds in the header', async () => {
    const { header, body } = await catchRetryHint(1_001);

    expect(header).toBe('2');
    expect(body).toMatchObject({ error: { retry_after_ms: 1_001 } });
  });

  it.each([
    ['negative', -1],
    ['fractional', 1_500.5],
    ['NaN', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
  ])(
    'omits both header and body hint when the hint is %s',
    async (_kind, retryAfterMs) => {
      const { header, body } = await catchRetryHint(retryAfterMs);

      expect(header).toBeUndefined();
      expect(body).toMatchObject({ error: { retryable: true } });
      expect(body).not.toHaveProperty('error.retry_after_ms');
    },
  );
});

describe('HttpExceptionFilter for a method the route does not accept', () => {
  it('answers a framework 405 as NOT_FOUND, without an Allow header', async () => {
    const { status, body, headers } = await catchException(
      new HttpException('Method Not Allowed', 405),
      '/v1/organizations/me/members',
    );

    expect(status).toHaveBeenCalledWith(404);
    expect(body).toMatchObject({
      error: { code: 'NOT_FOUND', message: 'Resource not found' },
    });
    expect(headers.has('Allow')).toBe(false);
  });
});

describe('HttpExceptionFilter for a wrapped database outage', () => {
  it('answers a retryable 503 when a seam wrapped a driver failure as INTERNAL_ERROR', async () => {
    const { status, body, header } = await catchException(
      new AppError({
        code: 'INTERNAL_ERROR',
        message: 'Idempotency storage is unavailable',
        retryable: false,
        cause: Object.assign(new Error('Connection terminated unexpectedly'), {
          name: 'PrismaClientInitializationError',
          code: 'P1001',
        }),
      }),
    );

    expect(status).toHaveBeenCalledWith(503);
    expect(header).toMatch(/^[12]$/);
    expect(body).toMatchObject({
      error: {
        code: 'DATABASE_UNAVAILABLE',
        retryable: true,
      },
    });
  });

  it('leaves an INTERNAL_ERROR with no database outage in its cause alone', async () => {
    const { status, body } = await catchException(
      new AppError({
        code: 'INTERNAL_ERROR',
        message: 'Graded admission is not wired for this route',
        retryable: false,
      }),
    );

    expect(status).toHaveBeenCalledWith(500);
    expect(body).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
  });
});

describe('HttpExceptionFilter unexpected fault capture (#465)', () => {
  function recordingCapture(): {
    readonly inputs: UnexpectedFaultInput[];
    readonly port: UnexpectedFaultCapturePort;
  } {
    const inputs: UnexpectedFaultInput[] = [];
    const port: UnexpectedFaultCapturePort = {
      captureUnexpectedFault(input: UnexpectedFaultInput): void {
        inputs.push(input);
      },
      async flushUnexpectedFaults(): Promise<boolean> {
        return true;
      },
    };
    return { inputs, port };
  }

  function catchCaptured(
    exception: unknown,
    port: UnexpectedFaultCapturePort,
  ): Promise<Caught> {
    return catchException(
      exception,
      '/v1/auth/login',
      retiredPublicApiMajor,
      'req_01J00000000000000000000000',
      false,
      port,
    );
  }

  it('captures an unknown exception once with request and route identity', async () => {
    const { inputs, port } = recordingCapture();
    const fault = new Error('boom');
    fault.name = 'BoomFault';

    await catchCaptured(fault, port);

    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({
      exception: fault,
      requestId: 'req_01J00000000000000000000000',
      routeTemplate: '/v1/auth/login',
    });
  });

  it('captures an AppError coded INTERNAL_ERROR once', async () => {
    const { inputs, port } = recordingCapture();
    const fault = new AppError({
      code: 'INTERNAL_ERROR',
      message: 'Graded admission is not wired for this route',
      retryable: false,
    });

    await catchCaptured(fault, port);

    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.exception).toBe(fault);
  });

  it('does not capture a classified AppError', async () => {
    const { inputs, port } = recordingCapture();

    await catchCaptured(
      new AppError({
        code: 'AI_SERVICE_UNAVAILABLE',
        message: 'AI service is temporarily unavailable',
        retryable: true,
        localRefusal: true,
      }),
      port,
    );

    expect(inputs).toHaveLength(0);
  });

  it('captures a framework HttpException answered 500', async () => {
    const { inputs, port } = recordingCapture();
    const fault = new HttpException('Internal Server Error', 500);

    await catchCaptured(fault, port);

    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.exception).toBe(fault);
  });

  it('does not capture a mapped HttpException 404', async () => {
    const { inputs, port } = recordingCapture();

    await catchCaptured(new HttpException('Not Found', 404), port);

    expect(inputs).toHaveLength(0);
  });

  it('does not capture an unknown Postgres outage remapped to 503', async () => {
    const { inputs, port } = recordingCapture();
    const outage = Object.assign(new Error('Connection terminated'), {
      name: 'PrismaClientInitializationError',
      code: 'P1001',
    });

    const { status, body } = await catchCaptured(outage, port);

    expect(status).toHaveBeenCalledWith(503);
    expect(body).toMatchObject({
      error: { code: 'DATABASE_UNAVAILABLE' },
    });
    expect(inputs).toHaveLength(0);
  });
});

describe('HttpExceptionFilter for a retired Public API major', () => {
  const MAJORS: readonly PublicApiMajorDef[] = [
    {
      major: 1,
      contractVersion: '1.4.0',
      status: 'retired',
      releasedAt: '2026-10-27',
      sunset: {
        successor: 2,
        deprecationAt: '2027-01-01T00:00:00Z',
        sunsetAt: '2028-01-01T00:00:00Z',
      },
    },
    {
      major: 2,
      contractVersion: '2.0.0',
      status: 'supported',
      releasedAt: '2027-01-01',
    },
  ];
  const retiredMajor = (method: string, url: string) =>
    retiredPublicApiMajor(method, url, MAJORS);

  it('names the concrete successor for a known route and method', async () => {
    const { body, status, headers } = await catchException(
      new NotFoundException(),
      OPERATION_CATALOG['writing.task1.grade'].path,
      retiredMajor,
    );
    expect(status).toHaveBeenCalledWith(410);
    expect(body).toMatchObject({
      error: {
        code: 'API_VERSION_RETIRED',
        retryable: false,
        details: {
          retired_major: 'v1',
          route_id: 'writing.task1.grade',
          successor: {
            id: 'writing.v2.task1.grade',
            method: 'POST',
            path: '/v2/ielts/writing/task1/grade',
            docs: '/docs?version=v2#writing.v2.task1.grade',
          },
        },
      },
    });
    expect(headers.get('Link')).toBe(
      '</docs?version=v2#writing.v2.task1.grade>; rel="successor-version"; title="writing.v2.task1.grade"',
    );
  });

  it('reports null successor and client impact for retired grading-json', async () => {
    const { body, status, headers } = await catchException(
      new NotFoundException(),
      '/v1/ielts/speaking/grading-json',
      retiredMajor,
    );
    expect(status).toHaveBeenCalledWith(410);
    expect(body).toMatchObject({
      error: {
        code: 'API_VERSION_RETIRED',
        details: {
          route_id: 'speaking.grading-json',
          successor: null,
          client_impact:
            'Retires with v1 under ADR-0138. Upload audio and use the v2 grading-job flow, which has a different request and response contract.',
        },
      },
    });
    expect(headers.get('Link')).toBeUndefined();
  });

  it.each([
    ['an unknown path', '/v1/never-existed'],
    [
      'an unknown method for a known path',
      '/v1/organizations/org_1/members?limit=5',
    ],
    ['the bare major', '/v1'],
  ])('links major documentation for %s', async (_kind, url) => {
    const { body, status, headers } = await catchException(
      new NotFoundException(),
      url,
      retiredMajor,
    );
    expect(status).toHaveBeenCalledWith(410);
    expect(body).toMatchObject({
      error: {
        code: 'API_VERSION_RETIRED',
        details: {
          retired_major: 'v1',
          successor_major: 'v2',
          successor_docs: '/docs?version=v2',
        },
      },
    });
    expect(headers.get('Link')).toBe(
      '</docs?version=v2>; rel="successor-version"; title="v2"',
    );
    expect(headers.get('Retry-After')).toBeUndefined();
  });

  it.each([
    ['a supported major', '/v2/missing'],
    ['a look-alike prefix', '/v10/missing'],
    ['an unversioned path', '/missing'],
  ])('keeps 404 for %s', async (_kind, url) => {
    const { status } = await catchException(
      new NotFoundException(),
      url,
      retiredMajor,
    );

    expect(status).toHaveBeenCalledWith(404);
  });

  it('leaves an application NOT_FOUND under a retired major alone', async () => {
    const { status } = await catchException(
      new AppError({
        code: 'NOT_FOUND',
        message: 'Resource not found',
        retryable: false,
      }),
      '/v1/organizations/org_1',
      retiredMajor,
    );

    expect(status).toHaveBeenCalledWith(404);
  });

  it('keeps the diagnostic on the log line and details on the envelope', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    try {
      const { body } = await catchException(
        new AppError({
          code: 'INVALID_REQUEST',
          message: 'Request failed validation',
          retryable: false,
          details: { '/candidate_name': 'Unexpected property' },
          diagnostic: 'multipart:unknown-field',
        }),
      );

      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'invalid_request',
          diagnostic: 'multipart:unknown-field',
        }),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('candidate_name');
      expect(JSON.stringify(body)).not.toContain('multipart:unknown-field');
    } finally {
      warn.mockRestore();
    }
  });

  it('names a resolver-capacity refusal on the log line, never the envelope', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    try {
      const { body } = await catchException(
        new AppError({
          code: 'IDENTITY_JWKS_SOURCE_UNAVAILABLE',
          message: 'JWKS source is unavailable',
          retryable: true,
          diagnostic: 'identity:jwks_resolver_full',
        }),
      );

      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'jwks_source_unavailable',
          diagnostic: 'identity:jwks_resolver_full',
        }),
      );
      expect(JSON.stringify(body)).not.toContain('jwks_resolver_full');
    } finally {
      warn.mockRestore();
    }
  });
});
