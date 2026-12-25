import {
  SPEAKING_AUDIO_MAX_BYTES,
  speakingAudioStagingObjectKey,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';

import {
  SpeakingAudioUploadHarness,
  audioAssetBody,
  uploadUrlBody,
} from '../../../../../test/support/speaking/speaking-audio-upload.controller.spec-support';

describe('Speaking Audio upload HTTP flow', () => {
  const harness = new SpeakingAudioUploadHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());

  const HEADERS = {
    host: 'sandbox.test',
    'x-api-key': 'aihub_sk_audio_upload_test',
    'x-user-identity': 'student-123',
  };

  async function createdIntent(payload: {
    readonly content_type: string;
    readonly byte_size: number;
  }) {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers: HEADERS,
      payload,
    });
    const assetId = uploadUrlBody(created).data.asset_id;
    const intent = harness.repository.intents.get(assetId);
    if (intent === undefined)
      throw new Error('upload intent was not persisted');
    return { assetId, intent };
  }

  function stageObject(
    intent: { readonly organizationId: string; readonly assetId: string },
    stored: { readonly contentType: string; readonly byteSize: number },
  ): void {
    harness.storage.objects.set(
      speakingAudioStagingObjectKey(intent.organizationId, intent.assetId),
      stored,
    );
  }

  function complete(
    assetId: string,
    headers: Record<string, string> = HEADERS,
  ) {
    return harness.app.inject({
      method: 'POST',
      url: `/v1/speaking/audio/uploads/${assetId}/complete`,
      headers,
    });
  }

  it('records only a verified object and makes successful completion idempotent', async () => {
    const { assetId, intent } = await createdIntent({
      content_type: 'audio/wav',
      byte_size: 1_024,
    });
    stageObject(intent, { contentType: 'audio/wav', byteSize: 1_024 });

    const first = await complete(assetId);

    expect(first.statusCode).toBe(201);
    expect(first.headers['cache-control']).toBe('no-store');
    const firstBody = audioAssetBody(first);
    const accepted = harness.repository.assets.get(assetId);
    if (accepted === undefined) throw new Error('Audio asset was not recorded');
    expect(accepted).toMatchObject({
      assetId,
      organizationId: 'org_audio_upload',
      endUserId: 'student-123',
      environment: 'sandbox',
      contentType: 'audio/wav',
      byteSize: 1_024,
    });
    expect(accepted.objectKey).toContain('/publication/pub_');
    expect(accepted.objectKey).not.toBe(intent.objectKey);
    expect(
      accepted.retentionExpiresAt.getTime() - accepted.acceptedAt.getTime(),
    ).toBe(30 * 24 * 60 * 60 * 1000);
    expect(harness.repository.intents.has(assetId)).toBe(false);

    const repeat = await complete(assetId);

    expect(repeat.statusCode).toBe(200);
    expect(audioAssetBody(repeat).data).toEqual(firstBody.data);
    expect(harness.storage.described).toEqual([
      speakingAudioStagingObjectKey(intent.organizationId, intent.assetId),
      accepted.objectKey,
    ]);
    expect(harness.repository.assets.size).toBe(1);
  });

  it('keeps a missing object retryable, but refuses another Organization or End-User', async () => {
    const { assetId, intent } = await createdIntent({
      content_type: 'audio/ogg',
      byte_size: 1_200,
    });

    const otherEndUser = await complete(assetId, {
      ...HEADERS,
      'x-user-identity': 'other-student',
    });
    const otherOrganization = await complete(assetId, {
      ...HEADERS,
      'x-api-key': 'aihub_sk_other',
    });
    expect(otherEndUser.statusCode).toBe(404);
    expect(otherOrganization.statusCode).toBe(404);
    expect(harness.storage.described).toEqual([]);

    const missing = await complete(assetId);
    expect(missing.statusCode).toBe(404);
    expect(harness.repository.intents.get(assetId)?.status).toBe('open');

    stageObject(intent, { contentType: 'audio/ogg', byteSize: 1_200 });
    const retried = await complete(assetId);
    expect(retried.statusCode).toBe(201);
    expect(harness.repository.assets.has(assetId)).toBe(true);
  });

  it.each([
    ['wrong stored type', { contentType: 'audio/mpeg', byteSize: 1_024 }, 400],
    ['undersized object', { contentType: 'audio/wav', byteSize: 99 }, 400],
    [
      'oversized object',
      { contentType: 'audio/wav', byteSize: SPEAKING_AUDIO_MAX_BYTES + 1 },
      413,
    ],
    ['unexpected size', { contentType: 'audio/wav', byteSize: 1_023 }, 400],
  ])(
    'rejects and deletes an object with %s',
    async (_, stored, expectedStatus) => {
      const { assetId, intent } = await createdIntent({
        content_type: 'audio/wav',
        byte_size: 1_024,
      });
      stageObject(intent, stored);

      const response = await complete(assetId);

      expect(response.statusCode).toBe(expectedStatus);
      expect(harness.storage.deleted).toEqual([
        intent.objectKey,
        speakingAudioStagingObjectKey(intent.organizationId, intent.assetId),
      ]);
      expect(harness.repository.intents.has(assetId)).toBe(false);
      expect(harness.repository.assets.has(assetId)).toBe(false);
    },
  );

  it('retains a rejected intent when best-effort object deletion fails', async () => {
    const { assetId, intent } = await createdIntent({
      content_type: 'audio/wav',
      byte_size: 1_024,
    });
    stageObject(intent, { contentType: 'audio/ogg', byteSize: 1_024 });
    harness.storage.deleteFails = true;

    const rejected = await complete(assetId);
    const repeated = await complete(assetId);

    expect(rejected.statusCode).toBe(400);
    expect(repeated.statusCode).toBe(404);
    expect(harness.repository.intents.get(assetId)?.status).toBe('rejected');
    expect(harness.repository.assets.has(assetId)).toBe(false);
  });

  it('leaves a valid intent open when object storage is unavailable', async () => {
    const { assetId } = await createdIntent({
      content_type: 'audio/wav',
      byte_size: 1_024,
    });
    harness.storage.unavailable = true;

    const response = await complete(assetId);

    expect(response.statusCode).toBe(503);
    expect(harness.repository.intents.get(assetId)?.status).toBe('open');
    expect(harness.repository.assets.has(assetId)).toBe(false);
  });
});
