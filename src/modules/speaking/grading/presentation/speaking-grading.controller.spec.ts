import { Readable } from 'node:stream';

import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { MockAgent, FormData as UndiciFormData } from 'undici/index.js';

import { AppModule } from '@/app.module';
import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { AppError } from '@/common/errors/app-error';
import { registerBodySizeGuard } from '@/common/http/hooks/body-size.hook';
import { registerRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { registerSecurityHeaders } from '@/common/http/hooks/security-headers.hook';
import { isRecord } from '@/common/is-record';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { generateRequestId } from '@/common/request-context/request-id';
import { SpeakingGradeResponseSchema } from '@/contracts/speaking/grading';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import {
  GRADED_ADMISSION,
  type GradedAdmissionPort,
} from '@/modules/gateway/admission/application/graded-admission.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { LOCAL_DEVELOPMENT_ORGANIZATION_ID } from '@/modules/identity/shared/presentation/user-identity/request-environment';
import { DISPATCH_ATTEMPT_RECORD } from '@/modules/metering/public/dispatch-attempts';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import {
  SPEAKING_AUDIO_ASSET_STORAGE,
  SPEAKING_AUDIO_UPLOAD_REPOSITORY,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import { SPEAKING_AUDIO_MAX_BYTES } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import {
  SPEAKING_MULTIPART_PARSER,
  type SpeakingMultipartParserPort,
} from '@/modules/speaking/grading/application/speaking-multipart-parser.port';
import {
  type InFlightCeiling,
  SPEAKING_UPLOADS_IN_FLIGHT_MAX,
  SPEAKING_UPLOAD_CEILING,
} from '@/modules/speaking/grading/application/speaking-upload-ceiling';
import { registerSpeakingJsonBodyCancellation } from '@/modules/speaking/grading/presentation/fastify-speaking-json-body.hook';
import { registerSpeakingMultipartParser } from '@/modules/speaking/grading/presentation/fastify-speaking-multipart.parser';
import { aiSpeakingFixture } from '../../../../../test/support/fixtures/json-fixtures';
import { useTestRuntimeConfiguration } from '../../../../../test/support/runtime/test-runtime-configuration';
import {
  FakeAudioRepository,
  speakingAsset,
} from '../../../../../test/support/speaking/speaking-grading-jobs.fixtures';

const speakingResponseSchema = Type.Object({
  meta: Type.Object({ operation: Type.String() }),
  data: SpeakingGradeResponseSchema,
});

function responseBody(response: { readonly payload: string }): unknown {
  const body: unknown = JSON.parse(response.payload);
  return body;
}

function expectError(
  response: { readonly payload: string },
  code: string,
  fields: {
    readonly retryable?: boolean;
    readonly retry_after_ms?: number;
  } = {},
): void {
  expect(responseBody(response)).toMatchObject({
    error: { code, ...fields },
  });
}

function speakingResponse(response: { readonly payload: string }) {
  return Value.Parse(speakingResponseSchema, responseBody(response));
}

function jsonBody(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  }
  if (value instanceof Uint8Array) {
    const parsed: unknown = JSON.parse(Buffer.from(value).toString('utf8'));
    return isRecord(parsed) ? parsed : undefined;
  }
  return undefined;
}

function multipartPayload(
  fields: Readonly<Record<string, string>>,
  audio: Buffer,
  options: Readonly<{ filename?: string; contentType?: string }> = {},
): { payload: Buffer; contentType: string } {
  const boundary = '----aihub-speaking-test-boundary';
  const parts: Buffer[] = [];
  const filename = options.filename ?? 'answer.wav';
  const contentType = options.contentType ?? 'audio/wav';

  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        'utf8',
      ),
    );
  }

  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
      'utf8',
    ),
    audio,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  );

  return {
    payload: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function speakingTimeout(): AppError {
  return new AppError({
    code: 'AI_SERVICE_TIMEOUT',
    message: 'AI service request timed out',
    retryable: true,
  });
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(speakingTimeout());
      return;
    }
    signal.addEventListener('abort', () => reject(speakingTimeout()), {
      once: true,
    });
  });
}

describe('Speaking grading HTTP flow', () => {
  let app: NestFastifyApplication;
  let mockAgent: MockAgent;
  let providerResponse: { statusCode: number; body: Record<string, unknown> };
  let outboundBody: UndiciFormData | undefined;
  let outboundJson: Record<string, unknown> | undefined;
  let abortJsonRequest = false;
  const createReadUrl = jest.fn(
    async ({ objectKey }: { readonly objectKey: string }) =>
      `https://signed-audio.test/${objectKey}`,
  );
  const audioRepository = new FakeAudioRepository();
  let admissionConsume: jest.SpyInstance;

  beforeAll(async () => {
    useTestRuntimeConfiguration({
      AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'true',
      SEAWEEDFS_AUDIO_ASSET_BUCKET: 'aihub-speaking-recordings',
      DOWNSTREAM_AI_SPEAKING_URL: 'https://ai-speaking.test',
      DOWNSTREAM_AI_SPEAKING_CLIENT_ID: 'speaking-client',
      DOWNSTREAM_AI_SPEAKING_SECRET_KEY: 'speaking-secret',
    });
    providerResponse = {
      statusCode: 200,
      body: aiSpeakingFixture('grading.response.json'),
    };

    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    mockAgent
      .get('https://ai-speaking.test')
      .intercept({
        method: 'POST',
        path: '/api/v1/speaking/grading',
        headers: {
          'x-client-id': 'speaking-client',
          'x-secret-key': 'speaking-secret',
        },
      })
      .reply((options) => {
        if (options.body instanceof UndiciFormData) {
          outboundBody = options.body;
        }
        return {
          statusCode: providerResponse.statusCode,
          data: providerResponse.body,
        };
      })
      .persist();
    mockAgent
      .get('https://ai-speaking.test')
      .intercept({
        method: 'POST',
        path: '/api/v1/speaking/grading-json',
        headers: {
          'x-client-id': 'speaking-client',
          'x-secret-key': 'speaking-secret',
        },
      })
      .reply((options) => {
        outboundJson = jsonBody(options.body);
        return {
          statusCode: providerResponse.statusCode,
          data: providerResponse.body,
        };
      })
      .persist();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(SPEAKING_AUDIO_UPLOAD_REPOSITORY)
      .useValue(audioRepository)
      .overrideProvider(SPEAKING_AUDIO_ASSET_STORAGE)
      .useValue({ createReadUrl })
      .overrideProvider(DownstreamHttpClient)
      .useValue(
        new DownstreamHttpClient(
          {
            'ai-speaking': 'https://ai-speaking.test',
            'ai-writing': 'https://ai-writing.test',
          },
          mockAgent,
          {
            'ai-speaking': {
              'x-client-id': 'speaking-client',
              'x-secret-key': 'speaking-secret',
            },
          },
        ),
      )
      .overrideProvider(DISPATCH_ATTEMPT_RECORD)
      .useValue(noOpDispatchAttemptRecord)
      .overrideProvider(CONCURRENCY_LIMITER)
      .useValue({
        acquire: async () => ({
          allowed: true,
          lease: { release: async () => undefined },
        }),
      })
      .overrideProvider(GRADED_ADMISSION)
      .useValue({ consume: async () => ({ stage: 'admitted' }) })
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({
        bodyLimit: 1024 * 1024,
        genReqId: () => generateRequestId(),
      }),
    );
    registerSpeakingMultipartParser(app.getHttpAdapter().getInstance());
    registerBodySizeGuard(app.getHttpAdapter().getInstance());
    registerRequestLifecycle(app.getHttpAdapter().getInstance());
    registerSecurityHeaders(app.getHttpAdapter().getInstance());
    registerSpeakingJsonBodyCancellation(app.getHttpAdapter().getInstance());
    app
      .getHttpAdapter()
      .getInstance()
      .addHook('preHandler', (request, _reply, done) => {
        if (
          abortJsonRequest &&
          request.url === '/v1/ielts/speaking/grading-json'
        ) {
          request.raw.emit('aborted');
        }
        done();
      });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    admissionConsume = jest.spyOn(
      app.get<GradedAdmissionPort>(GRADED_ADMISSION),
      'consume',
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it('forwards a valid multipart request and normalizes the scoring response', async () => {
    const request = multipartPayload(
      {
        part: '1',
        question_id: 'p1_hometown',
        prompt_text: 'Do you enjoy living in your hometown?',
        test_type: 'Practice',
      },
      Buffer.alloc(200, 1),
    );

    const response = await app.inject({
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
    expect(outboundBody?.get('user_id')).toBe('local-development');
    expect(outboundBody?.get('part')).toBe('1');
    expect(outboundBody?.get('question_id')).toBe('p1_hometown');
    expect(outboundBody?.get('prompt_text')).toBe(
      'Do you enjoy living in your hometown?',
    );
    const audio = outboundBody?.get('audio');
    const audioBytes =
      audio instanceof Blob ? Buffer.from(await audio.arrayBuffer()) : audio;
    expect(audioBytes).toEqual(Buffer.alloc(200, 1));
    expect(response.payload).not.toContain('speaking-secret');
  });

  it('applies the Practice default when test_type is omitted', async () => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(200);
    expect(outboundBody?.get('test_type')).toBe('Practice');
    expect(outboundBody?.get('prompt_text')).toBeNull();
    expect(outboundBody?.get('test_code')).toBeNull();
    expect(outboundBody?.get('transcript')).toBeNull();
  });

  it('forwards a valid JSON audio URL and normalizes the scoring response', async () => {
    outboundJson = undefined;
    const response = await app.inject({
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
    expect(outboundJson).toEqual({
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
      audioRepository.assets.clear();
      audioRepository.seed({
        ...speakingAsset(owner, retentionExpiresAt),
        assetId: RECORDING_ID,
        objectKey: `orgs/${owner?.organizationId}/speaking/${RECORDING_ID}/original`,
      });
    }

    function gradeRecording() {
      outboundJson = undefined;
      admissionConsume.mockClear();
      return app.inject({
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
      audioRepository.assets.clear();
      audioRepository.seedIntent({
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
      audioRepository.assets.clear();
      audioRepository.intents.clear();
      createReadUrl.mockClear();
    });

    it('grades a live asset owned by the same Organization, End User and environment', async () => {
      seedRecording(SELF);

      const response = await gradeRecording();

      expect(response.statusCode).toBe(200);
      expect(outboundJson).toMatchObject({ audio_url: RECORDING_URL });
    });

    it('signs the recorded private key for a coordinated publication', async () => {
      const objectKey =
        `orgs/${SELF.organizationId}/speaking/${RECORDING_ID}` +
        '/publication/pub_123e4567-e89b-12d3-a456-426614174000';
      audioRepository.assets.clear();
      audioRepository.seed({
        ...speakingAsset(SELF),
        assetId: RECORDING_ID,
        objectKey,
      });

      const response = await gradeRecording();

      expect(response.statusCode).toBe(200);
      expect(createReadUrl).toHaveBeenCalledWith({
        environment: 'production',
        objectKey,
      });
      expect(outboundJson).toMatchObject({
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
      expect(outboundJson).toBeUndefined();
    });

    it('refuses an asset past its retention deadline', async () => {
      seedRecording(SELF, new Date(Date.now() - 1));

      const response = await gradeRecording();

      expect(response.statusCode).toBe(404);
      expectError(response, 'NOT_FOUND');
      expect(outboundJson).toBeUndefined();
    });

    it.each(['open', 'rejected'] as const)(
      'refuses an upload that is %s, which is not an accepted asset yet',
      async (status) => {
        seedUpload(status);

        const response = await gradeRecording();

        expect(response.statusCode).toBe(404);
        expectError(response, 'NOT_FOUND');
        expect(outboundJson).toBeUndefined();
      },
    );

    // The admission step runs before the lookup: that order decides which
    // refusal a caller sees, so it is public behaviour (ADR-0057) and is
    // asserted over the real chain.
    it('charges admission for a refused lookup, so foreign ids cannot be probed for free', async () => {
      const response = await gradeRecording();

      expect(response.statusCode).toBe(404);
      expect(admissionConsume).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    'https://s3.wispace.app/aihub-speaking-samples/speaking-samples/part-1/sample.webm?X-Amz-Signature=abc',
  ])('dispatches an approved audio URL family: %s', async (audioUrl) => {
    outboundJson = undefined;
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading-json',
      headers: { 'content-type': 'application/json' },
      payload: { audio_url: audioUrl, part: 1, question_id: 'p1_hometown' },
    });

    expect(response.statusCode).toBe(200);
    expect(outboundJson).toMatchObject({ audio_url: audioUrl });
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
      outboundJson = undefined;
      const before = await getMetrics();
      const previous = Number(
        before.match(
          new RegExp(
            `aihub_speaking_audio_url_rejected_total\\{reason="${reason}"\\} (\\d+)`,
          ),
        )?.[1] ?? 0,
      );
      const response = await app.inject({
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
      expect(outboundJson).toBeUndefined();
      expect(after).toContain(
        `aihub_speaking_audio_url_rejected_total{reason="${reason}"} ${previous + 1}`,
      );
    },
  );

  it('maps a JSON upload deadline that expires while parsing to 504', async () => {
    outboundJson = undefined;
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(AbortSignal.abort());

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading-json',
        headers: { 'content-type': 'application/json' },
        payload: Readable.from([
          JSON.stringify({
            audio_url:
              'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
            part: 1,
            question_id: 'p1_hometown',
          }),
        ]),
      });

      expect(response.statusCode).toBe(504);
      expectError(response, 'AI_SERVICE_TIMEOUT');
      expect(outboundJson).toBeUndefined();
    } finally {
      timeout.mockRestore();
    }
  });

  it('does not expose the old unnamespaced JSON route alias', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/speaking/grading-json',
      headers: { 'content-type': 'application/json' },
      payload: {
        audio_url:
          'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
        part: 1,
        question_id: 'p1_hometown',
      },
    });

    expect(response.statusCode).toBe(404);
    expectError(response, 'NOT_FOUND');
  });

  it('applies JSON defaults and does not accept a client user_id', async () => {
    outboundJson = undefined;
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading-json',
      headers: { 'content-type': 'application/json' },
      payload: {
        audio_url:
          'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
        part: 1,
        question_id: 'p1_hometown',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(outboundJson).toMatchObject({
      user_id: 'local-development',
      test_type: 'Practice',
      prompt_text: null,
      test_code: null,
      transcript: null,
    });

    const override = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading-json',
      headers: { 'content-type': 'application/json' },
      payload: {
        audio_url:
          'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
        part: 1,
        question_id: 'p1_hometown',
        user_id: 'attacker-user',
      },
    });

    expect(override.statusCode).toBe(400);
    expectError(override, 'INVALID_REQUEST');
  });

  it.each([
    {},
    {
      audio_url:
        'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
      part: 1,
    },
    {
      audio_url: 'http://s3.wispace.app/audio/sample.mp3',
      part: 1,
      question_id: 'p1_hometown',
    },
    {
      audio_url: 'https://evil.example/audio/sample.mp3',
      part: 1,
      question_id: 'p1_hometown',
    },
    {
      audio_url: 'https://s3.wispace.app:8443/audio/sample.mp3',
      part: 1,
      question_id: 'p1_hometown',
    },
  ])('rejects invalid JSON audio request %#', async (payload) => {
    outboundJson = undefined;
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading-json',
      headers: { 'content-type': 'application/json' },
      payload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expectError(response, 'INVALID_REQUEST');
    expect(outboundJson).toBeUndefined();
  });

  it('maps a malformed JSON provider success body to a contract violation', async () => {
    providerResponse = {
      statusCode: 200,
      body: { status: 'success', data: { session_id: 'session-only' } },
    };

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading-json',
      headers: { 'content-type': 'application/json' },
      payload: {
        audio_url:
          'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
        part: 1,
        question_id: 'p1_hometown',
      },
    });

    expect(response.statusCode).toBe(502);
    expectError(response, 'AI_SERVICE_CONTRACT_VIOLATION');

    providerResponse = {
      statusCode: 200,
      body: aiSpeakingFixture('grading.response.json'),
    };
  });

  it.each([
    [400, 502, 'AI_SERVICE_ERROR', false],
    [429, 503, 'AI_SERVICE_THROTTLED', true],
    [500, 502, 'AI_SERVICE_ERROR', true],
  ] as const)(
    'maps JSON provider HTTP %i to the public error contract',
    async (providerStatus, publicStatus, errorCode, retryable) => {
      providerResponse = {
        statusCode: providerStatus,
        body: { detail: 'private JSON provider failure detail' },
      };

      try {
        const response = await app.inject({
          method: 'POST',
          url: '/v1/ielts/speaking/grading-json',
          headers: { 'content-type': 'application/json' },
          payload: {
            audio_url:
              'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
            part: 1,
            question_id: 'p1_hometown',
          },
        });

        expect(response.statusCode).toBe(publicStatus);
        expect(response.headers['cache-control']).toBe('no-store');
        expectError(response, errorCode, { retryable });
        expect(response.payload).not.toContain(
          'private JSON provider failure detail',
        );
      } finally {
        providerResponse = {
          statusCode: 200,
          body: aiSpeakingFixture('grading.response.json'),
        };
      }
    },
  );

  it('maps a JSON downstream timeout to the public timeout contract', async () => {
    const client = app.get(DownstreamHttpClient);
    const request = {
      audio_url:
        'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
      part: 1,
      question_id: 'p1_hometown',
    };
    const timeout = jest
      .spyOn(client, 'request')
      .mockRejectedValueOnce(speakingTimeout());

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading-json',
        headers: { 'content-type': 'application/json' },
        payload: request,
      });

      expect(response.statusCode).toBe(504);
      expectError(response, 'AI_SERVICE_TIMEOUT');
    } finally {
      timeout.mockRestore();
    }
  });

  it('maps a JSON client disconnect to the public timeout contract', async () => {
    abortJsonRequest = true;

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading-json',
        headers: { 'content-type': 'application/json' },
        payload: {
          audio_url:
            'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
          part: 1,
          question_id: 'p1_hometown',
        },
      });

      expect(response.statusCode).toBe(504);
      expectError(response, 'AI_SERVICE_TIMEOUT');
    } finally {
      abortJsonRequest = false;
    }
  });

  it('preserves a null fluency_metrics group from the provider', async () => {
    const providerBody = aiSpeakingFixture('grading.response.json');
    if (!isRecord(providerBody['data'])) {
      throw new Error('Fixture data must be an object');
    }
    providerResponse = {
      statusCode: 200,
      body: {
        ...providerBody,
        data: { ...providerBody['data'], fluency_metrics: null },
      },
    };

    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(200);
    expect(speakingResponse(response).data.fluency_metrics).toBeNull();

    providerResponse = {
      statusCode: 200,
      body: aiSpeakingFixture('grading.response.json'),
    };
  });

  it('rejects an unsupported test_type at the public boundary', async () => {
    const request = multipartPayload(
      {
        part: '1',
        question_id: 'p1_hometown',
        test_type: 'Exam',
      },
      Buffer.alloc(200, 1),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expectError(response, 'INVALID_REQUEST');
  });

  it('rejects a request that tries to override the verified downstream user', async () => {
    const request = multipartPayload(
      {
        user_id: 'attacker-user',
        part: '1',
        question_id: 'p1_hometown',
      },
      Buffer.alloc(200, 1),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(400);
    expectError(response, 'INVALID_REQUEST');
  });

  it('names the refused field back to an authenticated caller', async () => {
    const request = multipartPayload(
      {
        part: '1',
        question_id: 'p1_hometown',
        part_result_id: 'v2-only',
      },
      Buffer.alloc(200, 1),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(400);
    expect(responseBody(response)).toMatchObject({
      error: {
        code: 'INVALID_REQUEST',
        message: 'Request failed validation',
        details: { '/part_result_id': 'Unexpected property' },
      },
    });
    expect(response.payload).not.toContain('multipart:');
  });

  it('rejects missing required grading metadata before downstream dispatch', async () => {
    const request = multipartPayload(
      { question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(400);
    expectError(response, 'INVALID_REQUEST');
  });

  it('rejects unsupported audio formats at the public boundary', async () => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
      { filename: 'answer.txt', contentType: 'text/plain' },
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(400);
    expectError(response, 'INVALID_REQUEST');
  });

  it('rejects a declared body beyond the 26 MB operation limit', async () => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: {
        'content-type': request.contentType,
        'content-length': String(
          OPERATION_CATALOG['speaking.grading'].maxBodyBytes + 1,
        ),
      },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(413);
    expectError(response, 'PAYLOAD_TOO_LARGE');
  });

  it('rejects an uploaded audio file beyond the 25 MB audio limit', async () => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(SPEAKING_AUDIO_MAX_BYTES + 1, 1),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(413);
    expectError(response, 'PAYLOAD_TOO_LARGE');
  });

  it('accepts a full-size 25 MB audio file within the 26 MB wire ceiling', async () => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(SPEAKING_AUDIO_MAX_BYTES, 1),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(200);
  });

  it('accepts multipart audio above the global JSON body ceiling', async () => {
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(2 * 1024 * 1024, 1),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(200);
  });

  it('refuses a multipart grading over the per-process ceiling before reading its audio', async () => {
    const ceiling = app.get<InFlightCeiling>(SPEAKING_UPLOAD_CEILING);
    const parser = app.get<SpeakingMultipartParserPort>(
      SPEAKING_MULTIPART_PARSER,
    );
    const parse = jest.spyOn(parser, 'parse');
    const held = Array.from({ length: SPEAKING_UPLOADS_IN_FLIGHT_MAX }, () =>
      ceiling.enter(),
    );
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );
    outboundBody = undefined;

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading',
        headers: { 'content-type': request.contentType },
        payload: request.payload,
      });

      expect(response.statusCode).toBe(429);
      expectError(response, 'CONCURRENCY_LIMIT', {
        retryable: true,
        // The hint is spread over [1 s, 2 s) (#1352).
        retry_after_ms: expect.closeTo(1_499.5, -3) as number,
      });
      expect(parse).not.toHaveBeenCalled();
      expect(outboundBody).toBeUndefined();
    } finally {
      for (const leave of held) {
        leave();
      }
      parse.mockRestore();
    }

    const retried = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });
    expect(retried.statusCode).toBe(200);
  });

  it('maps an upload deadline cancellation through the envelope and releases its upload slot', async () => {
    const ceiling = app.get<InFlightCeiling>(SPEAKING_UPLOAD_CEILING);
    const held = Array.from(
      { length: SPEAKING_UPLOADS_IN_FLIGHT_MAX - 1 },
      () => ceiling.enter(),
    );
    const parser = app.get<SpeakingMultipartParserPort>(
      SPEAKING_MULTIPART_PARSER,
    );
    const originalParse = parser.parse.bind(parser);
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(AbortSignal.abort());
    parser.parse = async (_request, signal) => waitForAbort(signal);

    try {
      const request = multipartPayload(
        { part: '1', question_id: 'p1_hometown' },
        Buffer.alloc(200, 1),
      );
      const response = await app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading',
        headers: { 'content-type': request.contentType },
        payload: request.payload,
      });

      expect(response.statusCode).toBe(504);
      expectError(response, 'AI_SERVICE_TIMEOUT');
      const eighth = ceiling.enter();
      eighth();
    } finally {
      for (const leave of held) {
        leave();
      }
      parser.parse = originalParse;
      timeout.mockRestore();
    }
  });

  it('aborts upload work when the client disconnects', async () => {
    const parser = app.get<SpeakingMultipartParserPort>(
      SPEAKING_MULTIPART_PARSER,
    );
    const originalParse = parser.parse.bind(parser);
    parser.parse = async (source, signal) => {
      const pending = waitForAbort(signal);
      queueMicrotask(() => source.abort());
      return pending;
    };

    try {
      const request = multipartPayload(
        { part: '1', question_id: 'p1_hometown' },
        Buffer.alloc(200, 1),
      );
      await expect(
        Promise.resolve(
          app.inject({
            method: 'POST',
            url: '/v1/ielts/speaking/grading',
            headers: { 'content-type': request.contentType },
            payload: request.payload,
          }),
        ),
      ).rejects.toThrow('response destroyed before completion');
    } finally {
      parser.parse = originalParse;
    }
  });

  it('maps provider authentication failures without exposing provider detail', async () => {
    providerResponse = {
      statusCode: 401,
      body: { detail: 'private provider credential detail' },
    };

    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    // The provider rejecting AIHUB's credential is AIHUB's fault, so the
    // customer sees the unavailable answer and may retry (#845).
    expect(response.statusCode).toBe(503);
    expectError(response, 'AI_SERVICE_UNAVAILABLE', { retryable: true });
    expect(response.payload).not.toContain(
      'private provider credential detail',
    );

    providerResponse = {
      statusCode: 200,
      body: aiSpeakingFixture('grading.response.json'),
    };
  });

  it.each([400, 413, 500])(
    'maps provider HTTP %i to the shared service error',
    async (statusCode) => {
      providerResponse = {
        statusCode,
        body: { detail: 'private provider failure detail' },
      };

      const request = multipartPayload(
        { part: '1', question_id: 'p1_hometown' },
        Buffer.alloc(200, 1),
      );
      const response = await app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading',
        headers: { 'content-type': request.contentType },
        payload: request.payload,
      });

      expect(response.statusCode).toBe(502);
      expectError(response, 'AI_SERVICE_ERROR', {
        retryable: statusCode >= 500,
      });
      expect(response.payload).not.toContain('private provider failure detail');

      providerResponse = {
        statusCode: 200,
        body: aiSpeakingFixture('grading.response.json'),
      };
    },
  );

  it('maps a malformed provider success body to a contract violation', async () => {
    providerResponse = {
      statusCode: 200,
      body: { status: 'success', data: { session_id: 'session-only' } },
    };

    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );
    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/speaking/grading',
      headers: { 'content-type': request.contentType },
      payload: request.payload,
    });

    expect(response.statusCode).toBe(502);
    expectError(response, 'AI_SERVICE_CONTRACT_VIOLATION');

    providerResponse = {
      statusCode: 200,
      body: aiSpeakingFixture('grading.response.json'),
    };
  });

  it('answers audio the provider cannot read with a non-retryable 422, not a retryable 502', async () => {
    providerResponse = {
      statusCode: 500,
      body: aiSpeakingFixture('grading-convert-audio.500.json'),
    };
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading',
        headers: { 'content-type': request.contentType },
        payload: request.payload,
      });

      expect(response.statusCode).toBe(422);
      expectError(response, 'AUDIO_UNREADABLE', { retryable: false });
      expect(response.payload).not.toContain('error_convert_audio');
      expect(response.payload).not.toContain('Grading pipeline');
    } finally {
      providerResponse = {
        statusCode: 200,
        body: aiSpeakingFixture('grading.response.json'),
      };
    }
  });

  it('keeps a provider 500 without a known marker as a retryable AI service error', async () => {
    providerResponse = {
      statusCode: 500,
      body: {
        detail: 'Grading pipeline failed: [error_database] write failed',
      },
    };
    const request = multipartPayload(
      { part: '1', question_id: 'p1_hometown' },
      Buffer.alloc(200, 1),
    );

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/ielts/speaking/grading',
        headers: { 'content-type': request.contentType },
        payload: request.payload,
      });

      expect(response.statusCode).toBe(502);
      expectError(response, 'AI_SERVICE_ERROR', { retryable: true });
    } finally {
      providerResponse = {
        statusCode: 200,
        body: aiSpeakingFixture('grading.response.json'),
      };
    }
  });
});
