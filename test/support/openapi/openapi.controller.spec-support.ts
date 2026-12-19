import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { USER_ACCOUNT_REPOSITORY } from '@/modules/auth/accounts/application/user-account.port';
import type { LocalAccountStatus } from '@/modules/auth/local-credentials/public/local-auth';
import { AUTH_RATE_LIMITER } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { ALLOW_ALL_AUTH_RATE_LIMITER } from '@/modules/auth/testing/stubs/allow-all-auth-rate-limiter';
import { unboundedUserAccessVerificationAdmission } from '@/modules/auth/testing/stubs/unbounded-user-access-verification-admission';
import {
  NO_USER_ACCESS_TOKEN_REVOCATIONS,
  verifiedUserAccessToken,
} from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';
import { USER_ACCESS_TOKEN_REVOCATION_RECORD } from '@/modules/auth/user-access-tokens/application/user-access-token-revocation-record.port';
import { USER_ACCESS_DPOP_POLICY } from '@/modules/auth/web-sessions/application/access-token/user-access-token-dpop.port';
import { USER_ACCESS_TOKEN_VERIFIER } from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import { USER_ACCESS_VERIFICATION_ADMISSION } from '@/modules/auth/web-sessions/application/access-token/user-access-verification-admission';
import { UserAccessJwtGuard } from '@/modules/auth/web-sessions/presentation/guards/user-access-jwt.guard';
import { HttpExceptionFilter } from '@/modules/metering/public/http-exception-filter';
import { OpenApiController } from '@/openapi/openapi.controller';
import { registerTestHttpApplication } from '../http/register-test-http-application';

export class OpenApiControllerHarness {
  app!: NestFastifyApplication;
  status: LocalAccountStatus = 'active';
  revoked = false;
  invalidToken = false;
  remainingReads = Number.POSITIVE_INFINITY;
  compress = false;
  tokenId = 'test-token';

  async init(): Promise<void> {
    const moduleRef = await Test.createTestingModule({
      controllers: [OpenApiController],
      providers: [
        UserAccessJwtGuard,
        {
          provide: AUTH_RATE_LIMITER,
          useValue: {
            ...ALLOW_ALL_AUTH_RATE_LIMITER,
            consume: async () => ({
              allowed: this.remainingReads-- > 0,
              retryAfterMs: 1_000,
            }),
          },
        },
        {
          provide: USER_ACCESS_TOKEN_VERIFIER,
          useValue: {
            verify: async () => {
              if (this.invalidToken) throw new Error('Invalid token');
              return verifiedUserAccessToken('active-user', this.tokenId);
            },
          },
        },
        {
          provide: USER_ACCESS_TOKEN_REVOCATION_RECORD,
          useValue: {
            ...NO_USER_ACCESS_TOKEN_REVOCATIONS,
            isRevoked: async () => this.revoked,
          },
        },
        {
          provide: USER_ACCOUNT_REPOSITORY,
          useValue: { findUserAccountStatus: async () => this.status },
        },
        {
          provide: USER_ACCESS_VERIFICATION_ADMISSION,
          useFactory: unboundedUserAccessVerificationAdmission,
        },
        {
          provide: USER_ACCESS_DPOP_POLICY,
          useValue: {
            mode: 'off',
            verifier: { verify: async () => undefined },
          },
        },
      ],
    }).compile();

    this.app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    registerTestHttpApplication(this.app);
    // Model content coding by an intermediary after the controller's decision.
    this.app
      .getHttpAdapter()
      .getInstance()
      .addHook('onSend', async (request, reply, payload) => {
        if (
          this.compress &&
          request.headers['accept-encoding'] === 'gzip' &&
          reply.statusCode === 200 &&
          typeof payload === 'string'
        ) {
          reply.header('Content-Encoding', 'gzip');
          return promisify(gzip)(payload);
        }
        return payload;
      });
    this.app.useGlobalFilters(
      new HttpExceptionFilter({
        finalize: async () => undefined,
        recordUndeliveredResponse: async () => undefined,
      }),
    );
    await this.app.init();
    await this.app.getHttpAdapter().getInstance().ready();
  }

  async close(): Promise<void> {
    await this.app.close();
  }

  reset(): void {
    this.status = 'active';
    this.revoked = false;
    this.invalidToken = false;
    this.remainingReads = Number.POSITIVE_INFINITY;
    this.compress = false;
    this.tokenId = 'test-token';
  }
}
