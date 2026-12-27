import {
  createHttp2Harness,
  jsonRequest,
  serializedBody,
} from '../../../../../../test/support/gateway/downstream-http2-replay.spec-support';

describe('Undici HTTP/2 protocol replays', () => {
  describe('REFUSED_STREAM replay bounds', () => {
    it('bounds repeated and mixed protocol refusals', async () => {
      const repeated = createHttp2Harness(['refused', 'refused', 'success']);
      await repeated.ready;
      try {
        await expect(jsonRequest(repeated.client)).rejects.toMatchObject({
          code: 'AI_SERVICE_UNAVAILABLE',
        });
        expect(repeated.attempts).toHaveLength(2);
        expect(repeated.executions).toEqual([]);
      } finally {
        await repeated.close();
      }

      const goaway = createHttp2Harness([
        'goaway-below',
        'goaway-below',
        'success',
      ]);
      await goaway.ready;
      try {
        await expect(jsonRequest(goaway.client)).rejects.toMatchObject({
          code: 'AI_SERVICE_UNAVAILABLE',
        });
        expect(goaway.goawayCount).toBe(2);
        expect(goaway.executions).toEqual([]);
      } finally {
        await goaway.close();
      }

      const mixed = createHttp2Harness(['goaway-below', 'refused', 'success']);
      await mixed.ready;
      try {
        await expect(jsonRequest(mixed.client)).resolves.toMatchObject({
          status: 200,
          body: { ok: true },
        });
        expect(mixed.goawayCount).toBe(1);
        expect(mixed.attempts).toHaveLength(2);
        expect(mixed.executions).toEqual([serializedBody]);
      } finally {
        await mixed.close();
      }
    });
  });

  it('does not replay a multipart body and cancels a held replay within its deadline', async () => {
    const multipart = createHttp2Harness(['refused', 'success']);
    await multipart.ready;
    try {
      await expect(
        multipart.client.request(
          {
            method: 'POST',
            path: '/grade',
            body: {
              kind: 'multipart',
              fields: { user_id: 'student' },
              file: {
                fieldName: 'audio',
                filename: 'sample.wav',
                contentType: 'audio/wav',
                blob: new Blob(['audio bytes']),
              },
            },
          },
          {
            downstream: 'ai-speaking',
            requestId: 'req_http2_multipart',
            deadlineMs: 5_000,
            signal: AbortSignal.timeout(5_000),
          },
        ),
      ).rejects.toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });
      expect(multipart.attempts).toHaveLength(1);
    } finally {
      await multipart.close();
    }

    const held = createHttp2Harness(['goaway-below', 'hold', 'success']);
    await held.ready;
    const controller = new AbortController();
    const request = jsonRequest(held.client, controller.signal);
    try {
      await held.waitForStreams(1);
      controller.abort();
      await expect(request).rejects.toMatchObject({
        code: 'AI_SERVICE_TIMEOUT',
      });
      expect(held.goawayCount).toBe(1);
      expect(held.attempts).toHaveLength(1);
      expect(held.executions).toEqual([]);
    } finally {
      controller.abort();
      await held.close();
    }
  });
});
