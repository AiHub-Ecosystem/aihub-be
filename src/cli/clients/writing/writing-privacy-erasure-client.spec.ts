import { eraseWritingSubject } from './writing-privacy-erasure-client';

const TARGET = { url: 'https://writing.test/', token: 'secret-token' };
const SUBJECT = { organizationId: 'org_acme', endUserId: 'learner-1' };

function fetcher(response: Response | Error) {
  return jest.fn(async (_url: string, _init: RequestInit) => {
    if (response instanceof Error) throw response;
    return response;
  });
}

describe('eraseWritingSubject', () => {
  it('sends the recorded DELETE with bound identity headers and completes on 2xx', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 204 }));

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({ kind: 'completed', status: 204 });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://writing.test/v1/privacy/user-data',
      expect.objectContaining({
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer secret-token',
          'X-AIHUB-Organization-Id': 'org_acme',
          'X-AIHUB-User-Id': 'learner-1',
        },
        signal: expect.anything() as AbortSignal,
      }),
    );
  });

  it('retries a 503 that carries Retry-After without reading the body', async () => {
    const fetchImpl = fetcher(
      new Response('not json', {
        status: 503,
        headers: { 'Retry-After': '15' },
      }),
    );

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({ kind: 'retry', status: 503, retryAfterMs: 15_000 });
  });

  it('requires action on a 503 without Retry-After', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 503 }));

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({
      kind: 'action_required',
      errorCode: 'provider_disabled',
    });
  });

  it('retries a 503 whose Retry-After cannot be parsed, with the default', async () => {
    const fetchImpl = fetcher(
      new Response(null, {
        status: 503,
        headers: { 'Retry-After': 'soon' },
      }),
    );

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({ kind: 'retry', status: 503, retryAfterMs: 60_000 });
  });

  it('requires action on 401', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 401 }));

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({ kind: 'action_required', errorCode: 'unauthorized' });
  });

  it('reports a missing token without calling the provider', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 204 }));

    await expect(
      eraseWritingSubject(
        { url: TARGET.url, token: undefined },
        SUBJECT,
        fetchImpl as typeof fetch,
      ),
    ).resolves.toEqual({
      kind: 'action_required',
      errorCode: 'not_configured',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports a missing URL as not configured without calling the provider', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 204 }));

    await expect(
      eraseWritingSubject(
        { url: '', token: 'secret-token' },
        SUBJECT,
        fetchImpl as typeof fetch,
      ),
    ).resolves.toEqual({
      kind: 'action_required',
      errorCode: 'not_configured',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports another status as unexpected', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 500 }));

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({
      kind: 'action_required',
      errorCode: 'unexpected_status',
    });
  });

  it('retries one minute after a network failure or timeout', async () => {
    const fetchImpl = fetcher(new Error('connection refused'));

    await expect(
      eraseWritingSubject(TARGET, SUBJECT, fetchImpl as typeof fetch),
    ).resolves.toEqual({ kind: 'retry', status: 0, retryAfterMs: 60_000 });
  });
});
