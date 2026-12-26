import { AppError } from '@/common/errors/app-error';
import type { ErrorCode } from '@/common/errors/error-code';

import {
  recoveryOutcomeForFailure,
  recoveryOutcomeForResponse,
  recoveryOutcomeForStatus,
} from './ai-service-recovery-outcome';

const noFailureContext = {
  providerTimeout: false,
  responseStatus: undefined,
} as const;

function appError(code: ErrorCode, downstreamStatus?: number): AppError {
  return new AppError({
    code,
    message: 'failure',
    retryable: true,
    ...(downstreamStatus === undefined ? {} : { downstreamStatus }),
  });
}

describe('recoveryOutcomeForStatus', () => {
  it.each([500, 502, 503, 504])('resets recovery on provider %i', (status) => {
    expect(recoveryOutcomeForStatus(status)).toBe('provider_failure');
  });

  it('resets recovery on 408 and 429', () => {
    expect(recoveryOutcomeForStatus(408)).toBe('provider_failure');
    expect(recoveryOutcomeForStatus(429)).toBe('provider_failure');
  });

  it('reports no outcome on credential rejection 401 and 403', () => {
    expect(recoveryOutcomeForStatus(401)).toBeUndefined();
    expect(recoveryOutcomeForStatus(403)).toBeUndefined();
  });

  it('counts other provider 4xx answers as success', () => {
    expect(recoveryOutcomeForStatus(400)).toBe('success');
    expect(recoveryOutcomeForStatus(404)).toBe('success');
    expect(recoveryOutcomeForStatus(422)).toBe('success');
  });

  it('counts 2xx and 3xx answers as success', () => {
    expect(recoveryOutcomeForStatus(200)).toBe('success');
    expect(recoveryOutcomeForStatus(204)).toBe('success');
    expect(recoveryOutcomeForStatus(302)).toBe('success');
  });
});

describe('recoveryOutcomeForResponse', () => {
  it('agrees with the breaker on unreadable audio despite a 5xx status', () => {
    expect(recoveryOutcomeForResponse(500, 'AUDIO_UNREADABLE')).toBeUndefined();
    expect(recoveryOutcomeForResponse(503, 'AUDIO_UNREADABLE')).toBeUndefined();
  });

  it('maps other named provider errors by status', () => {
    expect(recoveryOutcomeForResponse(503, 'NOT_FOUND')).toBe(
      'provider_failure',
    );
    expect(recoveryOutcomeForResponse(404, 'NOT_FOUND')).toBe('success');
  });
});

describe('recoveryOutcomeForFailure', () => {
  it('reports a real provider timeout as provider failure', () => {
    expect(
      recoveryOutcomeForFailure(appError('AI_SERVICE_TIMEOUT'), {
        ...noFailureContext,
        providerTimeout: true,
      }),
    ).toBe('provider_failure');
  });

  it('reports no outcome for a caller abort mapped to a timeout', () => {
    expect(
      recoveryOutcomeForFailure(appError('AI_SERVICE_TIMEOUT'), {
        ...noFailureContext,
        providerTimeout: false,
      }),
    ).toBeUndefined();
  });

  it('reports a post-dispatch unavailable failure without a status as provider failure', () => {
    expect(
      recoveryOutcomeForFailure(
        appError('AI_SERVICE_UNAVAILABLE'),
        noFailureContext,
      ),
    ).toBe('provider_failure');
  });

  it('reports a reset mid-body after a 2xx header as provider failure', () => {
    expect(
      recoveryOutcomeForFailure(appError('AI_SERVICE_UNAVAILABLE'), {
        ...noFailureContext,
        responseStatus: 200,
      }),
    ).toBe('provider_failure');
  });

  it('agrees with the breaker on unreadable audio', () => {
    expect(
      recoveryOutcomeForFailure(appError('AUDIO_UNREADABLE', 500), {
        ...noFailureContext,
        responseStatus: 500,
      }),
    ).toBeUndefined();
  });

  it('falls back to the received status for other failures', () => {
    expect(
      recoveryOutcomeForFailure(appError('AI_SERVICE_ERROR', 503), {
        ...noFailureContext,
        responseStatus: 503,
      }),
    ).toBe('provider_failure');
    expect(
      recoveryOutcomeForFailure(new Error('body read failed'), {
        ...noFailureContext,
        responseStatus: 200,
      }),
    ).toBe('success');
    expect(
      recoveryOutcomeForFailure(new Error('never sent'), noFailureContext),
    ).toBeUndefined();
  });
});
