import assert from 'node:assert/strict';
import { cpus, platform, release } from 'node:os';
import { performance } from 'node:perf_hooks';

import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { LightMyRequestResponse } from 'fastify';

import { supportedPublicApiMajors } from '@/catalog/majors/public-api-majors';
import { UserAccessJwtGuard } from '@/modules/auth/public/web-sessions';
import { buildOpenApiDocument } from '@/openapi/document/build-openapi-document';
import { OpenApiController } from '@/openapi/openapi.controller';
import { registerRequestHooks } from '@/register-request-hooks';

function stats(samples: number[]): {
  p50Ms: number | undefined;
  p95Ms: number | undefined;
} {
  samples.sort((left, right) => left - right);
  return {
    p50Ms: samples[Math.floor(samples.length * 0.5)],
    p95Ms: samples[Math.floor(samples.length * 0.95)],
  };
}

async function main(): Promise<void> {
  const module = await Test.createTestingModule({
    controllers: [OpenApiController],
  })
    // Measure the document path separately from database/JWT/rate-limit latency.
    .overrideGuard(UserAccessJwtGuard)
    .useValue({ canActivate: () => true })
    .compile();
  const app = module.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(),
  );
  registerRequestHooks(app.getHttpAdapter().getInstance(), undefined);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const results = [];
  try {
    for (const major of supportedPublicApiMajors()) {
      const builds: number[] = [];
      const serializations: number[] = [];
      let bytes = 0;
      // Discard 20 warmups, retain 200 independent build/serialization samples.
      for (let sample = 0; sample < 220; sample++) {
        const start = performance.now();
        const document = buildOpenApiDocument(major);
        const built = performance.now();
        const body = JSON.stringify(document);
        const end = performance.now();
        bytes = Buffer.byteLength(body);
        if (sample >= 20) {
          builds.push(built - start);
          serializations.push(end - built);
        }
      }
      const url = `/openapi/v${major.major}.json`;
      const full = await app.inject({ url });
      assert.equal(full.statusCode, 200);
      assert.equal(full.payload, JSON.stringify(buildOpenApiDocument(major)));
      const fullReads: number[] = [];
      const conditionalReads: number[] = [];
      // Discard 20 warmups, retain 500 sequential in-process HTTP samples.
      for (let sample = 0; sample < 520; sample++) {
        const start = performance.now();
        await app.inject({ url });
        if (sample >= 20) fullReads.push(performance.now() - start);
      }
      const etag = full.headers.etag;
      // Also runs against the pre-#696 controller, which has no validator.
      if (typeof etag === 'string') {
        for (let sample = 0; sample < 520; sample++) {
          const start = performance.now();
          const response: LightMyRequestResponse = await app.inject({
            url,
            headers: { 'if-none-match': etag },
          });
          assert.equal(response.statusCode, 304);
          assert.equal(response.payload, '');
          if (sample >= 20) conditionalReads.push(performance.now() - start);
        }
      }
      results.push({
        major: major.major,
        bytes,
        build: stats(builds),
        serialize: stats(serializations),
        http: stats(fullReads),
        conditionalHttp: conditionalReads.length
          ? stats(conditionalReads)
          : null,
      });
    }
  } finally {
    await app.close();
  }
  console.log(
    JSON.stringify(
      {
        date: new Date().toISOString(),
        runtime: process.versions['bun'],
        os: `${platform()} ${release()}`,
        cpu: cpus()[0]?.model,
        results,
      },
      null,
      2,
    ),
  );
}

void main();
