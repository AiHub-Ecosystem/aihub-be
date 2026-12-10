import {
  SPEAKING_AUDIO_MAX_BYTES,
  speakingAudioStagingObjectKey,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';

import {
  SpeakingAudioUploadHarness,
  audioAssetBody,
  expectErrorCode,
  uploadUrlBody,
} from '../../../../../test/support/speaking/speaking-audio-upload.controller.spec-support';

describe('Speaking Audio upload HTTP flow', () => {
  const harness = new SpeakingAudioUploadHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it.each([
    ['no grading scope', 'aihub_sk_no_scope', 403, 'FORBIDDEN'],
    ['Writing-only scope', 'aihub_sk_writing_only', 403, 'FORBIDDEN'],
    [
      'empty effective scopes after Speaking entitlement removal',
      'aihub_sk_no_entitlement',
      403,
      'FORBIDDEN',
    ],
    ['revoked API key', 'aihub_sk_revoked', 401, 'UNAUTHORIZED'],
    ['suspended Organization', 'aihub_sk_suspended_org', 403, 'FORBIDDEN'],
  ])(
    'denies %s before any upload side effect on all routes',
    async (_, apiKey, expectedStatus, expectedCode) => {
      const create = await harness.app.inject({
        method: 'POST',
        url: '/v1/speaking/audio/uploads',
        headers: {
          host: 'sandbox.test',
          'x-api-key': 'aihub_sk_audio_upload_test',
          'x-user-identity': 'student-123',
        },
        payload: { content_type: 'audio/wav', byte_size: 1_024 },
      });
      const assetId = uploadUrlBody(create).data.asset_id;
      const intent = harness.repository.intents.get(assetId);
      if (intent === undefined)
        throw new Error('upload intent was not persisted');
      harness.storage.objects.set(
        speakingAudioStagingObjectKey(intent.organizationId, intent.assetId),
        {
          contentType: 'audio/wav',
          byteSize: 1_024,
        },
      );

      for (const endpoint of [
        {
          path: '/v1/speaking/audio/uploads',
          payload: { content_type: 'audio/wav', byte_size: 1_024 },
        },
        { path: `/v1/speaking/audio/uploads/${assetId}/refresh` },
        { path: `/v1/speaking/audio/uploads/${assetId}/complete` },
      ]) {
        const before = {
          intents: harness.repository.intents.size,
          assets: harness.repository.assets.size,
          signed: harness.storage.signed.length,
          described: harness.storage.described.length,
        };
        const response = await harness.app.inject({
          method: 'POST',
          url: endpoint.path,
          headers: {
            host: 'sandbox.test',
            'x-api-key': apiKey,
            'x-user-identity': 'student-123',
          },
          ...(endpoint.payload === undefined
            ? {}
            : { payload: endpoint.payload }),
        });

        expect(response.statusCode).toBe(expectedStatus);
        expectErrorCode(response, expectedCode);
        expect(harness.repository.intents.size).toBe(before.intents);
        expect(harness.repository.assets.size).toBe(before.assets);
        expect(harness.storage.signed).toHaveLength(before.signed);
        expect(harness.storage.described).toHaveLength(before.described);
      }
    },
  );

  it.each(['audio/mp3', 'audio/x-wav', 'audio/x-m4a', 'application/ogg'])(
    'rejects unsupported MIME value %s before creating an upload intent',
    async (contentType) => {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/speaking/audio/uploads',
        headers: {
          host: 'sandbox.test',
          'x-api-key': 'aihub_sk_audio_upload_test',
          'x-user-identity': 'student-123',
        },
        payload: { content_type: contentType, byte_size: 100 },
      });

      expect(response.statusCode).toBe(400);
      expectErrorCode(response, 'INVALID_REQUEST');
    },
  );

  it('accepts the 100-byte minimum and rejects a declaration over 25 MiB', async () => {
    const headers = {
      host: 'sandbox.test',
      'x-api-key': 'aihub_sk_audio_upload_test',
      'x-user-identity': 'student-123',
    };
    const minimum = await harness.app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: { content_type: 'audio/ogg', byte_size: 100 },
    });
    const oversized = await harness.app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers,
      payload: {
        content_type: 'audio/ogg',
        byte_size: SPEAKING_AUDIO_MAX_BYTES + 1,
      },
    });

    expect(minimum.statusCode).toBe(201);
    expect(oversized.statusCode).toBe(413);
    expect(harness.repository.intents.size).toBe(1);
  });

  it.each([
    ['v1', 'v2'],
    ['v2', 'v1'],
  ])(
    'shares an audio asset from %s with %s while retaining owner checks',
    async (createdMajor, completedMajor) => {
      const headers = {
        host: 'sandbox.test',
        'x-api-key': 'aihub_sk_audio_upload_test',
        'x-user-identity': 'student-123',
      };
      const created = await harness.app.inject({
        method: 'POST',
        url: `/${createdMajor}/speaking/audio/uploads`,
        headers,
        payload: { content_type: 'audio/wav', byte_size: 1024 },
      });
      expect(created.statusCode).toBe(201);
      const assetId = uploadUrlBody(created).data.asset_id;
      const base = `/${completedMajor}/speaking/audio/uploads/${assetId}`;
      for (const foreignHeaders of [
        { ...headers, 'x-user-identity': 'other-user' },
        { ...headers, 'x-api-key': 'aihub_sk_other' },
        { ...headers, 'x-api-key': 'aihub_sk_generated_identity' },
      ]) {
        for (const action of ['refresh', 'complete']) {
          const foreign = await harness.app.inject({
            method: 'POST',
            url: `${base}/${action}`,
            headers: foreignHeaders,
          });
          expect(foreign.statusCode).toBe(404);
        }
      }
      const refreshed = await harness.app.inject({
        method: 'POST',
        url: `${base}/refresh`,
        headers,
      });
      expect(refreshed.statusCode).toBe(200);
      expect(uploadUrlBody(refreshed).data.asset_id).toBe(assetId);
      harness.storage.objects.set(
        speakingAudioStagingObjectKey('org_audio_upload', assetId),
        { contentType: 'audio/wav', byteSize: 1024 },
      );
      const completed = await harness.app.inject({
        method: 'POST',
        url: `${base}/complete`,
        headers,
      });
      expect(completed.statusCode).toBe(201);
      const replay = await harness.app.inject({
        method: 'POST',
        url: `/${createdMajor}/speaking/audio/uploads/${assetId}/complete`,
        headers,
      });
      expect(replay.statusCode).toBe(200);
      expect(audioAssetBody(replay).data).toEqual(
        audioAssetBody(completed).data,
      );
      expect(harness.repository.assets.size).toBe(1);
    },
  );

  it('creates an owner-bound intent and a signed URL for the server key', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/speaking/audio/uploads',
      headers: {
        host: 'sandbox.test',
        'x-api-key': 'aihub_sk_audio_upload_test',
        'x-user-identity': 'student-123',
      },
      payload: { content_type: 'audio/wav', byte_size: 1_024 },
    });

    expect(response.statusCode).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = uploadUrlBody(response);
    expect(body.data.upload_url).toMatch(/^https:\/\/s3\.wispace\.app\//);
    expect(body.data.asset_id).toMatch(/^aud_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(body.data).toMatchObject({
      upload_url: body.data.upload_url,
      method: 'PUT',
      headers: {
        'Content-Type': 'audio/wav',
        'Content-Length': '1024',
      },
    });
    const assetId = body.data.asset_id;
    const intent = harness.repository.intents.get(assetId);
    expect(intent).toBeDefined();
    if (intent === undefined)
      throw new Error('upload intent was not persisted');
    expect(intent).toMatchObject({
      assetId,
      organizationId: 'org_audio_upload',
      endUserId: 'student-123',
      environment: 'sandbox',
      objectKey: `orgs/org_audio_upload/speaking/${assetId}/original`,
      contentType: 'audio/wav',
      byteSize: 1_024,
      status: 'open',
    });
    expect(intent.expiresAt.getTime() - intent.createdAt.getTime()).toBe(
      60 * 60 * 1000,
    );
    expect(harness.storage.signed).toEqual([
      {
        environment: 'sandbox',
        objectKey: speakingAudioStagingObjectKey(
          intent.organizationId,
          intent.assetId,
        ),
        contentType: 'audio/wav',
        byteSize: 1_024,
      },
    ]);
    expect(harness.repository.assets.size).toBe(0);
    expect(response.body).not.toContain('student-123');
  });
});
