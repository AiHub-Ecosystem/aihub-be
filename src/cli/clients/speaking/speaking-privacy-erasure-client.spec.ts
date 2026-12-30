import { eraseSpeakingSubject } from './speaking-privacy-erasure-client';

const target = { url: 'https://speaking.test/', token: 'private-token' };
const subject = { organizationId: 'org_acme', endUserId: 'learner-1' };

function fetcher(response: Response | Error) {
  return jest.fn(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
}

describe('eraseSpeakingSubject', () => {
  it('calls the authenticated DELETE with both identity headers', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 204 }));

    await expect(
      eraseSpeakingSubject(target, subject, fetchImpl as typeof fetch),
    ).resolves.toEqual({ kind: 'completed', status: 204 });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://speaking.test/v1/privacy/user-data',
      expect.objectContaining({
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer private-token',
          'X-AIHUB-Organization-Id': 'org_acme',
          'X-AIHUB-User-Id': 'learner-1',
        },
      }),
    );
  });

  it('requires operator action when the token or URL is missing', async () => {
    const fetchImpl = fetcher(new Response(null, { status: 204 }));

    await expect(
      eraseSpeakingSubject(
        { url: target.url, token: undefined },
        subject,
        fetchImpl as typeof fetch,
      ),
    ).resolves.toEqual({
      kind: 'action_required',
      errorCode: 'not_configured',
    });
    await expect(
      eraseSpeakingSubject(
        { url: '', token: target.token },
        subject,
        fetchImpl as typeof fetch,
      ),
    ).resolves.toEqual({
      kind: 'action_required',
      errorCode: 'not_configured',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('requires action on 401 and an unconfigured 503', async () => {
    await expect(
      eraseSpeakingSubject(
        target,
        subject,
        fetcher(new Response(null, { status: 401 })) as typeof fetch,
      ),
    ).resolves.toEqual({ kind: 'action_required', errorCode: 'unauthorized' });
    await expect(
      eraseSpeakingSubject(
        target,
        subject,
        fetcher(new Response(null, { status: 503 })) as typeof fetch,
      ),
    ).resolves.toEqual({
      kind: 'action_required',
      errorCode: 'provider_disabled',
    });
  });

  it('retries a transient 503 or transport failure without reading the body', async () => {
    await expect(
      eraseSpeakingSubject(
        target,
        subject,
        fetcher(
          new Response('private response', {
            status: 503,
            headers: { 'Retry-After': '5' },
          }),
        ) as typeof fetch,
      ),
    ).resolves.toEqual({ kind: 'retry', status: 503, retryAfterMs: 5_000 });
    await expect(
      eraseSpeakingSubject(
        target,
        subject,
        fetcher(new Error('private transport detail')) as typeof fetch,
      ),
    ).resolves.toEqual({ kind: 'retry', status: 0, retryAfterMs: 60_000 });
  });
});
