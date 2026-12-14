import { AppError } from '@/common/errors/app-error';
import { speakingAudioStagingObjectKey } from '@/modules/speaking/audio/domain/speaking-audio-asset';

import {
  SpeakingAudioUploadHarness,
  expectErrorCode,
  uploadUrlBody,
} from '../../../../../test/support/speaking/speaking-audio-upload.controller.spec-support';

describe('Speaking Audio upload HTTP flow', () => {
  const harness = new SpeakingAudioUploadHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it('requires the generated ID to refresh and complete a Production upload', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_generated_identity',
    };
    const start = await harness.app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/wav', byte_size: 1_024 },
    });
    expect(start.statusCode).toBe(201);
    const identity = start.headers['x-user-identity'];
    expect(typeof identity).toBe('string');
    if (typeof identity !== 'string') throw new Error('Missing generated ID');
    const assetId = uploadUrlBody(start).data.asset_id;
    harness.storage.objects.set(
      speakingAudioStagingObjectKey('org_audio_upload', assetId),
      {
        contentType: 'audio/wav',
        byteSize: 1_024,
      },
    );

    for (const [action, status] of [
      ['refresh', 200],
      ['complete', 201],
    ] as const) {
      const url = `/v1/speaking/audio/uploads/${assetId}/${action}`;
      const missing = await harness.app.inject({
        method: 'POST',
        url,
        headers,
      });
      expect(missing.statusCode).toBe(401);
      expectErrorCode(missing, 'USER_IDENTITY_REQUIRED');
      const otherUser = await harness.app.inject({
        method: 'POST',
        url,
        headers: { ...headers, 'x-user-identity': 'another-user' },
      });
      expect(otherUser.statusCode).toBe(404);
      const owner = await harness.app.inject({
        method: 'POST',
        url,
        headers: { ...headers, 'x-user-identity': identity },
      });
      expect(owner.statusCode).toBe(status);
      expect(owner.headers['x-user-identity']).toBeUndefined();
    }

    expect(harness.repository.assets.get(assetId)).toMatchObject({
      endUserId: identity,
      environment: 'production',
    });
  });

  it('refreshes only for the same owner and leaves the intent deadline unchanged', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_audio_upload_test',
      'x-user-identity': 'student-123',
    };
    const created = await harness.app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/webm', byte_size: 2_048 },
    });
    const assetId = uploadUrlBody(created).data.asset_id;
    const before = harness.repository.intents.get(assetId);
    if (before === undefined)
      throw new Error('upload intent was not persisted');

    const refreshed = await harness.app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/refresh`,
      headers,
    });

    expect(refreshed.statusCode).toBe(200);
    expect(uploadUrlBody(refreshed).data).toMatchObject({
      asset_id: assetId,
      method: 'PUT',
      headers: {
        'Content-Type': 'audio/webm',
        'Content-Length': '2048',
      },
      intent_expires_at: before.expiresAt.toISOString(),
    });
    expect(harness.storage.signed).toHaveLength(2);
    expect(harness.storage.signed[0]).toEqual(harness.storage.signed[1]);
    expect(harness.repository.intents.get(assetId)?.expiresAt).toEqual(
      before.expiresAt,
    );

    const wrongOwner = await harness.app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/refresh`,
      headers: { ...headers, 'x-user-identity': 'different-student' },
    });

    expect(wrongOwner.statusCode).toBe(404);
    expect(harness.storage.signed).toHaveLength(2);
  });

  it('refuses refresh and completion after the intent expiry', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_audio_upload_test',
      'x-user-identity': 'student-123',
    };
    const created = await harness.app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/wav', byte_size: 512 },
    });
    const assetId = uploadUrlBody(created).data.asset_id;
    harness.currentTime = new Date(
      harness.currentTime.getTime() + 60 * 60 * 1000,
    );

    const refresh = await harness.app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/refresh`,
      headers,
    });
    const complete = await harness.app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/complete`,
      headers,
    });

    expect(refresh.statusCode).toBe(404);
    expect(complete.statusCode).toBe(404);
    expect(harness.storage.signed).toHaveLength(1);
    expect(harness.storage.described).toEqual([]);
    expect(harness.repository.intents.get(assetId)?.status).toBe('open');
    expect(harness.repository.assets.has(assetId)).toBe(false);
  });

  it('keeps the intent open when the request deadline interrupts storage verification', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_audio_upload_test',
      'x-user-identity': 'student-123',
    };
    const created = await harness.app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/wav', byte_size: 1_024 },
    });
    const assetId = uploadUrlBody(created).data.asset_id;
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(
        AbortSignal.abort(new DOMException('expired', 'TimeoutError')),
      );
    const describe = jest
      .spyOn(harness.storage, 'describeObject')
      .mockImplementation(async (_input, signal) => {
        if (signal?.aborted === true)
          throw new AppError({
            code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
            message: 'Storage unavailable',
            retryable: true,
          });
        throw new Error('caller deadline did not reach storage');
      });
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: `/v1/speaking/audio/uploads/${assetId}/complete`,
        headers,
      });
      expect(response.statusCode).toBe(503);
      expect(harness.repository.intents.get(assetId)?.status).toBe('open');
      expect(harness.repository.assets.size).toBe(0);
    } finally {
      timeout.mockRestore();
      describe.mockRestore();
    }
  });
});
