import { AppError, internalError } from './app-error';

describe('AppError', () => {
  it('serializes only the public error envelope', () => {
    const error = new AppError({
      code: 'AI_SERVICE_ERROR',
      message: 'The AI service failed',
      retryable: true,
      details: { operation: 'writing.task1.grade' },
      cause: new Error('private downstream body'),
    });

    expect(error.toEnvelope('req-123')).toEqual({
      error: {
        code: 'AI_SERVICE_ERROR',
        message: 'The AI service failed',
        request_id: 'req-123',
        retryable: true,
        details: { operation: 'writing.task1.grade' },
      },
    });
    expect(error.httpStatus).toBe(502);
  });

  it('serializes a retry hint at the top level and removes its legacy details key', () => {
    const error = new AppError({
      code: 'RATE_LIMITED',
      message: 'Rate limit exceeded',
      retryable: true,
      retryAfterMs: 12_345,
      details: { operation: 'writing.task1.grade', retry_after_ms: 999 },
    });

    expect(error.toEnvelope('req-789')).toEqual({
      error: {
        code: 'RATE_LIMITED',
        message: 'Rate limit exceeded',
        request_id: 'req-789',
        retryable: true,
        retry_after_ms: 12_345,
        details: { operation: 'writing.task1.grade' },
      },
    });
  });

  it('serializes retryable timeouts and non-retryable errors', () => {
    const timeout = new AppError({
      code: 'AI_SERVICE_TIMEOUT',
      message: 'The AI service timed out',
      retryable: true,
    });

    expect(timeout.toEnvelope('req-timeout').error.retryable).toBe(true);

    const error = new AppError({
      code: 'INVALID_REQUEST',
      message: 'Request failed validation',
      retryable: false,
    });

    expect(error.toEnvelope('req-000')).toEqual({
      error: {
        code: 'INVALID_REQUEST',
        message: 'Request failed validation',
        request_id: 'req-000',
        retryable: false,
      },
    });
  });

  it('omits invalid retry hints', () => {
    const error = new AppError({
      code: 'RATE_LIMITED',
      message: 'Rate limit exceeded',
      retryable: true,
      retryAfterMs: -1,
    });

    expect(error.toEnvelope('req-invalid-hint')).toEqual({
      error: {
        code: 'RATE_LIMITED',
        message: 'Rate limit exceeded',
        request_id: 'req-invalid-hint',
        retryable: true,
      },
    });
  });

  it('uses a safe envelope for an unknown error', () => {
    const error = new Error('private stack and body');

    expect(AppError.toEnvelope(error, 'req-456')).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
        request_id: 'req-456',
        retryable: false,
      },
    });
  });

  it('keeps internal error messages private in the public envelope', () => {
    const error = internalError('database query failed: private detail');

    expect(error.message).toBe('database query failed: private detail');
    expect(error.toEnvelope('req-internal')).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
        request_id: 'req-internal',
        retryable: false,
      },
    });
  });

  it('hides direct INTERNAL_ERROR wording, cause, and diagnostic while keeping retryability', () => {
    const error = new AppError({
      code: 'INTERNAL_ERROR',
      message: 'Object storage bulkhead exhausted',
      retryable: true,
      diagnostic: 'object_storage:bulkhead_exhausted',
      cause: new Error('raw storage response'),
    });

    expect(error.toEnvelope('req-direct')).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
        request_id: 'req-direct',
        retryable: true,
      },
    });
  });
});
