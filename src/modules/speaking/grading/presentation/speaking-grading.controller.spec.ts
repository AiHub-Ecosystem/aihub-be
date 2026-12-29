import { getMetrics } from '@/common/observability/metrics/metrics';
import { LOCAL_DEVELOPMENT_ORGANIZATION_ID } from '@/modules/identity/shared/presentation/user-identity/request-environment';
import {
  speakingMp3Bytes,
  speakingWavBytes,
} from '../../../../../test/support/speaking/audio-fixtures';
import { speakingAsset } from '../../../../../test/support/speaking/speaking-grading-jobs.fixtures';
import {
  SpeakingGradingHarness,
  expectError,
  multipartPayload,
  speakingResponse,
} from '../../../../../test/support/speaking/speaking-grading.controller.spec-support';

describe('Speaking grading HTTP flow', () => {
  const harness = new SpeakingGradingHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());
  it('forwards a valid multipart request and normalizes the scoring response', async () => {
    const request = multipartPayload(
      {
        part: '1',
        question_id: 'p1_hometown',
        prompt_text: 'Do you enjoy living in your hometown?',
        test_type: 'Practice',
      },
      speakingWavBytes(200),
    );

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = speakingResponse(response);
    expect(body.meta.operation).toBe('speaking.grading');
    expect(body.data.scorability.is_scorable).toBe(false);
    expect(Number.isFinite(body.data.estimated_band.overall)).toBe(true);
    expect(body.data.transcript.word_count).toBeGreaterThanOrEqual(0);
    expect(body.data.fluency_metrics).toMatchObject({ speech_rate_wpm: null });
    expect(
      Array.isArray(body.data.pronunciation_detail.words[0]?.syllables),
    ).toBe(true);
    expect(
      Array.isArray(body.data.pronunciation_detail.words[0]?.phonemes),
    ).toBe(true);
    expect(Array.isArray(body.data.language_analysis.grammar_errors)).toBe(
      true,
    );
    expect(Array.isArray(body.data.language_analysis.vocabulary_upgrades)).toBe(
      true,
    );
    expect(body.data).not.toHaveProperty('performance_timing');
    expect(body.data).not.toHaveProperty('session_id');
    expect(body.data).not.toHaveProperty('test_id');
    expect(body.data).not.toHaveProperty('user_id');
    expect(harness.outboundBody?.get('user_id')).toBe('local-development');
    expect(harness.outboundBody?.get('part')).toBe('1');
    expect(harness.outboundBody?.get('question_id')).toBe('p1_hometown');
    expect(harness.outboundBody?.get('prompt_text')).toBe(
      'Do you enjoy living in your hometown?',
    );
    const audio = harness.outboundBody?.get('audio');
    const audioBytes =
      audio instanceof Blob ? Buffer.from(await audio.arrayBuffer()) : audio;
    expect(audioBytes).toEqual(speakingWavBytes(200));
    expect(response.payload).not.toContain('speaking-secret');
  });

  it.each([
    ['malformed bytes', Buffer.alloc(200, 1)],
    ['bytes from a different audio format', speakingMp3Bytes(200)],
  ])('refuses %s before downstream dispatch', async (_label, audio) => {
    harness.outboundBody = undefined;
    const filename = 'caller-controlled-secret.wav';
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      audio,
      { filename, contentType: 'audio/wav' },
    );

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(400);
    expectError(response, 'INVALID_REQUEST');
    expect(harness.outboundBody).toBeUndefined();
    expect(response.payload).not.toContain(filename);
  });

  it('refuses a zero-quota Production Organization with PRODUCTION_ACCESS_REQUIRED and no provider call', async () => {
    harness.monthlyRequestQuota = 0;
    harness.outboundBody = undefined;
    harness.admissionConsume.mockClear();
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown', prompt_text: 'Hometown?' },
      speakingWavBytes(200),
    );

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: {
        'content-type': request.contentType,
        host: 'api.aihubproduction.com',
      },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(403);
    expectError(response, 'PRODUCTION_ACCESS_REQUIRED', { retryable: false });
    expect(harness.outboundBody).toBeUndefined();
    expect(harness.admissionConsume).not.toHaveBeenCalled();
  });

  it('applies the Practice default when test_type is omitted', async () => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      speakingWavBytes(200),
    );

    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(200);
    expect(harness.outboundBody?.get('test_type')).toBe('Practice');
    expect(harness.outboundBody?.get('prompt_text')).toBeNull();
    expect(harness.outboundBody?.get('test_code')).toBeNull();
    expect(harness.outboundBody?.get('transcript')).toBeNull();
  });

  it('forwards a valid JSON audio URL and normalizes the scoring response', async () => {
    harness.outboundJson = undefined;
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading-json',
      headers: { 'content-type': 'application/json' },
      payload: {
        audio_url:
          'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm?signature=contract-test',
        part: 1,
        question_id: 'p1_hometown',
        prompt_text: 'Do you enjoy living in your hometown?',
        test_type: 'Practice',
        test_code: 'TEST-001',
        transcript: null,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = speakingResponse(response);
    expect(body.meta.operation).toBe('speaking.grading-json');
    expect(body.data).not.toHaveProperty('performance_timing');
    expect(body.data).not.toHaveProperty('user_id');
    expect(harness.outboundJson).toEqual({
      user_id: 'local-development',
      part: 1,
      question_id: 'p1_hometown',
      audio_url:
        'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm?signature=contract-test',
      test_type: 'Practice',
      prompt_text: 'Do you enjoy living in your hometown?',
      test_code: 'TEST-001',
      transcript: null,
    });
  });

  describe('customer recording URL', () => {
    const SELF = {
      organizationId: LOCAL_DEVELOPMENT_ORGANIZATION_ID,
      endUserId: 'local-development',
      environment: 'production',
    } as const;
    const RECORDING_ID = 'aud_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const RECORDING_URL = `https://s3.wispace.app/aihub-speaking-recordings/orgs/${LOCAL_DEVELOPMENT_ORGANIZATION_ID}/speaking/${RECORDING_ID}/original?X-Amz-Signature=abc`;

    function seedRecording(
      owner: Parameters<typeof speakingAsset>[0],
      retentionExpiresAt?: Date,
    ): void {
      harness.audioRepository.assets.clear();
      harness.audioRepository.seed({
        ...speakingAsset(owner, retentionExpiresAt),
        assetId: RECORDING_ID,
        objectKey: `orgs/${owner?.organizationId}/speaking/${RECORDING_ID}/original`,
      });
    }

    function gradeRecording() {
      harness.outboundJson = undefined;
      harness.admissionConsume.mockClear();
      return harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading-json',
        headers: { 'content-type': 'application/json' },
        payload: {
          audio_url: RECORDING_URL,
          part: 1,
          question_id: 'p1_hometown',
        },
      });
    }

    function seedUpload(status: 'open' | 'rejected'): void {
      harness.audioRepository.assets.clear();
      harness.audioRepository.seedIntent({
        ...SELF,
        assetId: RECORDING_ID,
        objectKey: `orgs/${SELF.organizationId}/speaking/${RECORDING_ID}/original`,
        contentType: 'audio/wav',
        byteSize: 200,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        status,
      });
    }

    afterEach(() => {
      harness.audioRepository.assets.clear();
      harness.audioRepository.intents.clear();
      harness.createReadUrl.mockClear();
    });

    it('grades a live asset owned by the same Organization, End User and environment', async () => {
      seedRecording(SELF);

      const response = await gradeRecording();

      expect(response.statusCode).toBe(200);
      expect(harness.outboundJson).toMatchObject({ audio_url: RECORDING_URL });
    });

    it('signs the recorded private key for a coordinated publication', async () => {
      const objectKey =
        `orgs/${SELF.organizationId}/speaking/${RECORDING_ID}` +
        '/publication/pub_123e4567-e89b-12d3-a456-426614174000';
      harness.audioRepository.assets.clear();
      harness.audioRepository.seed({
        ...speakingAsset(SELF),
        assetId: RECORDING_ID,
        objectKey,
      });

      const response = await gradeRecording();

      expect(response.statusCode).toBe(200);
      expect(harness.createReadUrl).toHaveBeenCalledWith({
        environment: 'production',
        objectKey,
      });
      expect(harness.outboundJson).toMatchObject({
        audio_url: `https://signed-audio.test/${objectKey}`,
      });
    });

    it.each([
      ['an asset owned by another End User', { ...SELF, endUserId: 'user_b' }],
      ['an asset of another environment', { ...SELF, environment: 'sandbox' }],
    ] as const)('refuses %s as an unknown asset', async (_name, owner) => {
      seedRecording(owner);

      const response = await gradeRecording();

      expect(response.statusCode).toBe(404);
      expectError(response, 'NOT_FOUND');
      expect(harness.outboundJson).toBeUndefined();
    });

    it('refuses an asset past its retention deadline', async () => {
      seedRecording(SELF, new Date(Date.now() - 1));

      const response = await gradeRecording();

      expect(response.statusCode).toBe(404);
      expectError(response, 'NOT_FOUND');
      expect(harness.outboundJson).toBeUndefined();
    });

    it.each(['open', 'rejected'] as const)(
      'refuses an upload that is %s, which is not an accepted asset yet',
      async (status) => {
        seedUpload(status);

        const response = await gradeRecording();

        expect(response.statusCode).toBe(404);
        expectError(response, 'NOT_FOUND');
        expect(harness.outboundJson).toBeUndefined();
      },
    );

    // The admission step runs before the lookup: that order decides which
    // refusal a caller sees, so it is public behaviour (ADR-0057) and is
    // asserted over the real chain.
    it('charges admission for a refused lookup, so foreign ids cannot be probed for free', async () => {
      const response = await gradeRecording();

      expect(response.statusCode).toBe(404);
      expect(harness.admissionConsume).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    'https://s3.wispace.app/aihub-speaking-samples/speaking-samples/part-1/sample.webm?X-Amz-Signature=abc',
  ])('dispatches an approved audio URL family: %s', async (audioUrl) => {
    harness.outboundJson = undefined;
    const response = await harness.app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading-json',
      headers: { 'content-type': 'application/json' },
      payload: { audio_url: audioUrl, part: 1, question_id: 'p1_hometown' },
    });

    expect(response.statusCode).toBe(200);
    expect(harness.outboundJson).toMatchObject({ audio_url: audioUrl });
  });

  it.each([
    [
      'https://s3.wispace.app/aihub-speaking-recordings/orgs/org_other/speaking/aud_01ARZ3NDEKTSV4RRFFQ69G5FAV/original',
      'foreign_tenant',
    ],
    [
      `https://s3.wispace.app/aihub-user-assets/orgs/${LOCAL_DEVELOPMENT_ORGANIZATION_ID}/avatar.webp`,
      'unapproved_bucket',
    ],
  ] as const)(
    'rejects %s before dispatch and increments its metric',
    async (audioUrl, reason) => {
      harness.outboundJson = undefined;
      const before = await getMetrics();
      const previous = Number(
        before.match(
          new RegExp(
            `aihub_speaking_audio_url_rejected_total\\{reason="${reason}"\\} (\\d+)`,
          ),
        )?.[1] ?? 0,
      );
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading-json',
        headers: { 'content-type': 'application/json' },
        payload: { audio_url: audioUrl, part: 1, question_id: 'p1_hometown' },
      });
      const after = await getMetrics();

      expect(response.statusCode).toBe(400);
      expectError(response, 'INVALID_REQUEST');
      expect(response.payload).not.toContain(reason);
      expect(response.payload).not.toContain(audioUrl);
      expect(harness.outboundJson).toBeUndefined();
      expect(after).toContain(
        `aihub_speaking_audio_url_rejected_total{reason="${reason}"} ${previous + 1}`,
      );
    },
  );
});
