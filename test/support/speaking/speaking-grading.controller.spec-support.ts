import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import {
  Test,
  type TestingModule,
  type TestingModuleBuilder,
} from '@nestjs/testing';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { MockAgent, FormData as UndiciFormData } from 'undici/index.js';

import { AppModule } from '@/app.module';
import { AppError } from '@/common/errors/app-error';
import { registerBodySizeGuard } from '@/common/http/hooks/body-size.hook';
import { registerRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { registerSecurityHeaders } from '@/common/http/hooks/security-headers.hook';
import { isRecord } from '@/common/is-record';
import { generateRequestId } from '@/common/request-context/request-id';
import { SpeakingGradeResponseSchema } from '@/contracts/speaking/grading';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import {
  GRADED_ADMISSION,
  type GradedAdmissionPort,
} from '@/modules/gateway/admission/application/graded-admission.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DISPATCH_ATTEMPT_RECORD } from '@/modules/metering/public/dispatch-attempts';
import { noOpDispatchAttemptRecord } from '@/modules/metering/testing/no-op-dispatch-attempt-record';
import {
  SPEAKING_AUDIO_ASSET_STORAGE,
  SPEAKING_AUDIO_UPLOAD_REPOSITORY,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import { registerSpeakingJsonBodyCancellation } from '@/modules/speaking/grading/presentation/fastify-speaking-json-body.hook';
import { registerSpeakingMultipartParser } from '@/modules/speaking/grading/presentation/fastify-speaking-multipart.parser';
import { aiSpeakingFixture } from '../fixtures/json-fixtures';
import { useTestRuntimeConfiguration } from '../runtime/test-runtime-configuration';
import { FakeAudioRepository } from './speaking-grading-jobs.fixtures';

export function allowAllConcurrencyAndAdmission(
  builder: TestingModuleBuilder,
): TestingModuleBuilder {
  return builder
    .overrideProvider(CONCURRENCY_LIMITER)
    .useValue({
      acquire: async () => ({
        allowed: true,
        lease: { release: async () => undefined },
      }),
    })
    .overrideProvider(GRADED_ADMISSION)
    .useValue({ consume: async () => ({ stage: 'admitted' }) });
}

export function createSpeakingTestApp(
  moduleRef: TestingModule,
): NestFastifyApplication {
  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      bodyLimit: 1024 * 1024,
      genReqId: () => generateRequestId(),
    }),
  );
  const instance = app.getHttpAdapter().getInstance();
  registerSpeakingMultipartParser(instance);
  registerBodySizeGuard(instance);
  registerRequestLifecycle(instance);
  registerSecurityHeaders(instance);
  return app;
}

export const speakingResponseSchema = Type.Object({
  meta: Type.Object({ operation: Type.String() }),
  data: SpeakingGradeResponseSchema,
});

export function responseBody(response: { readonly payload: string }): unknown {
  const body: unknown = JSON.parse(response.payload);
  return body;
}

export function expectError(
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

export function speakingResponse(response: { readonly payload: string }) {
  return Value.Parse(speakingResponseSchema, responseBody(response));
}

export function jsonBody(value: unknown): Record<string, unknown> | undefined {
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

export function multipartPayload(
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

export function speakingTimeout(): AppError {
  return new AppError({
    code: 'AI_SERVICE_TIMEOUT',
    message: 'AI service request timed out',
    retryable: true,
  });
}

export function waitForAbort(signal: AbortSignal): Promise<never> {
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

export class SpeakingGradingHarness {
  app!: NestFastifyApplication;
  mockAgent!: MockAgent;
  providerResponse!: { statusCode: number; body: Record<string, unknown> };
  outboundBody: UndiciFormData | undefined;
  outboundJson: Record<string, unknown> | undefined;
  abortJsonRequest = false;
  readonly createReadUrl = jest.fn(
    async ({ objectKey }: { readonly objectKey: string }) =>
      `https://signed-audio.test/${objectKey}`,
  );
  readonly audioRepository = new FakeAudioRepository();
  admissionConsume!: jest.SpyInstance;

  /** The concrete downstream client this app registered, for spying in specs. */
  downstreamHttpClient(): DownstreamHttpClient {
    return this.app.get(DownstreamHttpClient);
  }

  async init(): Promise<void> {
    useTestRuntimeConfiguration({
      AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'true',
      SEAWEEDFS_AUDIO_ASSET_BUCKET: 'aihub-speaking-recordings',
      DOWNSTREAM_AI_SPEAKING_URL: 'https://ai-speaking.test',
      DOWNSTREAM_AI_SPEAKING_CLIENT_ID: 'speaking-client',
      DOWNSTREAM_AI_SPEAKING_SECRET_KEY: 'speaking-secret',
    });
    this.providerResponse = {
      statusCode: 200,
      body: aiSpeakingFixture('grading.response.json'),
    };

    this.mockAgent = new MockAgent();
    this.mockAgent.disableNetConnect();
    this.mockAgent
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
          this.outboundBody = options.body;
        }
        return {
          statusCode: this.providerResponse.statusCode,
          data: this.providerResponse.body,
        };
      })
      .persist();
    this.mockAgent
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
        this.outboundJson = jsonBody(options.body);
        return {
          statusCode: this.providerResponse.statusCode,
          data: this.providerResponse.body,
        };
      })
      .persist();

    const builder = Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(SPEAKING_AUDIO_UPLOAD_REPOSITORY)
      .useValue(this.audioRepository)
      .overrideProvider(SPEAKING_AUDIO_ASSET_STORAGE)
      .useValue({ createReadUrl: this.createReadUrl })
      .overrideProvider(DownstreamHttpClient)
      .useValue(
        new DownstreamHttpClient(
          {
            'ai-speaking': 'https://ai-speaking.test',
            'ai-writing': 'https://ai-writing.test',
          },
          this.mockAgent,
          {
            'ai-speaking': {
              'x-client-id': 'speaking-client',
              'x-secret-key': 'speaking-secret',
            },
          },
        ),
      )
      .overrideProvider(DISPATCH_ATTEMPT_RECORD)
      .useValue(noOpDispatchAttemptRecord);
    const moduleRef = await allowAllConcurrencyAndAdmission(builder).compile();

    this.app = createSpeakingTestApp(moduleRef);
    registerSpeakingJsonBodyCancellation(
      this.app.getHttpAdapter().getInstance(),
    );
    this.app
      .getHttpAdapter()
      .getInstance()
      .addHook('preHandler', (request, _reply, done) => {
        if (
          this.abortJsonRequest &&
          request.url === '/v1/ielts/speaking/grading-json'
        ) {
          request.raw.emit('aborted');
        }
        done();
      });
    await this.app.init();
    await this.app.getHttpAdapter().getInstance().ready();
    this.admissionConsume = jest.spyOn(
      this.app.get<GradedAdmissionPort>(GRADED_ADMISSION),
      'consume',
    );
  }

  async close(): Promise<void> {
    await this.app.close();
  }
}
