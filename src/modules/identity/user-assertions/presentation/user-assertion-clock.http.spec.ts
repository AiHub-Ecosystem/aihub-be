import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { generateRequestId } from '@/common/request-context/request-id';
import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';
import {
  API_KEY_AUTHENTICATOR,
  type AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import type { OrganizationIdentityConfig } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import { REQUEST_ENVIRONMENT_CONFIG } from '@/modules/identity/shared/application/request-environment-config.port';
import type { UserAssertionReplayMarkerPort } from '@/modules/identity/user-assertions/application/user-assertion-replay-marker.port';
import { UserAssertionVerifier } from '@/modules/identity/user-assertions/application/user-assertion-verifier';
import { UserIdentityResolver } from '@/modules/identity/user-assertions/application/user-identity-resolver';
import { USER_IDENTITY_RESOLVER } from '@/modules/identity/user-assertions/application/user-identity-resolver.port';
import { HttpExceptionFilter } from '@/modules/metering/shared/presentation/http-exception.filter';
import { END_USER_ERASURE_FENCE } from '@/modules/privacy/public/end-user-erasure-fence';
import { GetSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/get-speaking-grading-job';
import { SubmitSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/submit-speaking-grading-job';
import { SpeakingGradingJobsController } from '@/modules/speaking/grading-jobs/presentation/speaking-grading-jobs.controller';
import { registerTestHttpApplication } from '../../../../../test/support/http/register-test-http-application';
import { joseUserAssertionCrypto } from '../../../../../test/support/identity/user-assertion-verifier.spec-support';

const START = 1_700_000_000;

describe('Signed User Assertion clock rollback over HTTP', () => {
  let app: NestFastifyApplication;
  let assertion: string;
  let applicationNow = START;
  let redisNow = START;
  let protectedOperations = 0;
  let receivedIdempotencyKey: string | readonly string[] | undefined;
  let receivedUserId: string | undefined;
  const markers = new Map<string, number>();

  beforeAll(async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const jwks = {
      keys: [
        { ...(await exportJWK(publicKey)), kid: 'clock-test', alg: 'RS256' },
      ],
    };
    const config: OrganizationIdentityConfig = {
      organizationId: 'org_clock',
      issuer: 'https://clock.example.test',
      jwksUrl: null,
      publicKeysJwks: jwks,
      allowedAlgorithms: ['RS256'],
      maxAssertionTtlSeconds: 300,
      status: 'active',
    };
    assertion = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'clock-test' })
      .setIssuer(config.issuer)
      .setAudience('aihub')
      .setSubject('student_clock')
      .setJti('clock-rollback')
      .setIssuedAt(START - 10)
      .setExpirationTime(START + 100)
      .sign(privateKey);
    const replayMarkers: UserAssertionReplayMarkerPort = {
      currentTimeSeconds: async () => {
        for (const [key, expiresAt] of markers) {
          if (expiresAt <= redisNow) markers.delete(key);
        }
        return redisNow;
      },
      reserve: async (input) => {
        const key = JSON.stringify([
          input.organizationId,
          input.environment,
          input.jti,
        ]);
        if (input.expiresAtSeconds <= redisNow || markers.has(key))
          return false;
        markers.set(key, input.expiresAtSeconds);
        return true;
      },
    };
    const resolver = new UserIdentityResolver(
      { findActiveByOrganizationId: async () => config },
      new UserAssertionVerifier(
        { resolve: async () => jwks, validateRemote: async () => jwks },
        joseUserAssertionCrypto(),
        replayMarkers,
        () => applicationNow,
      ),
    );
    const authenticated: AuthenticatedApiKey = {
      organizationId: config.organizationId,
      apiKeyId: 'ak_clock',
      environment: 'production',
      scopes: ['speaking.grade'],
      allowedEnvironments: ['production'],
      rateLimitRpm: 600,
      maxConcurrent: 20,
      monthlyRequestQuota: null,
      hardStopOnQuota: false,
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [SpeakingGradingJobsController],
      providers: [
        {
          provide: API_KEY_AUTHENTICATOR,
          useValue: { authenticate: async () => authenticated },
        },
        { provide: USER_IDENTITY_RESOLVER, useValue: resolver },
        {
          provide: REQUEST_ENVIRONMENT_CONFIG,
          useValue: {
            AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
            AIHUB_PRODUCTION_HOST: 'api.clock.test',
          },
        },
        {
          provide: END_USER_ERASURE_FENCE,
          useValue: { isFenced: async () => false },
        },
        {
          provide: SubmitSpeakingGradingJob,
          useValue: {
            execute: async (
              input: Parameters<SubmitSpeakingGradingJob['execute']>[0],
            ) => {
              receivedIdempotencyKey = input.idempotencyKey;
              receivedUserId = input.context.userId;
              protectedOperations += 1;
              return {
                result: {
                  job_id: 'sgj_01J00000000000000000000001',
                  status: 'queued',
                },
                replay: false,
              };
            },
          },
        },
        { provide: GetSpeakingGradingJob, useValue: {} },
      ],
    })
      .overrideGuard(RateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => generateRequestId() }),
    );
    app.useGlobalFilters(
      new HttpExceptionFilter({
        finalize: async () => undefined,
        recordUndeliveredResponse: async () => undefined,
      }),
    );
    registerTestHttpApplication(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  beforeEach(() => {
    applicationNow = START;
    redisNow = START;
    protectedOperations = 0;
    receivedIdempotencyKey = undefined;
    receivedUserId = undefined;
    markers.clear();
  });

  afterAll(async () => app?.close());

  function submit() {
    return app.inject({
      method: 'POST',
      url: '/v2/ielts/speaking/grading-jobs',
      headers: {
        host: 'api.clock.test',
        'x-api-key': 'test-key',
        'x-user-identity': assertion,
      },
      payload: {
        audio_asset_id: 'aud_01J00000000000000000000001',
        part: 1,
        question_id: 'p1_hometown',
      },
    });
  }

  it.each([0, 2])(
    'never runs protected work twice with a %i-second application rollback',
    async (rollback) => {
      expect((await submit()).statusCode).toBe(202);
      expect(markers.size).toBe(1);
      expect(receivedIdempotencyKey).toBeUndefined();
      expect(receivedUserId).toBe('student_clock');

      for (const elapsed of [50, 159, 160, 161, 162]) {
        redisNow = START + elapsed;
        applicationNow = redisNow - rollback;
        const replay = await submit();

        expect(replay.statusCode).toBe(401);
        expect(replay.json()).toMatchObject({
          error: { code: 'INVALID_USER_IDENTITY' },
        });
        expect(protectedOperations).toBe(1);
        expect(markers.size).toBe(elapsed < 160 ? 1 : 0);
      }
    },
  );
});
