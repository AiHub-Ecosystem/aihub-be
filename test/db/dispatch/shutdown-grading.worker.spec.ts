import { Blob } from 'node:buffer';
import { existsSync } from 'node:fs';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { AppModule } from '@/app.module';
import { generateRequestId } from '@/common/request-context/request-id';
import { SPEAKING_AUDIO_ASSET_STORAGE } from '@/modules/speaking/audio/application/speaking-audio-upload.port';
// The Jest setup file forces NODE_ENV=test; the background grading consumer is
// disabled there, and this regression exists to exercise it (#1985).
process.env['NODE_ENV'] = 'development';

/**
 * The body of `shutdown-grading-regression.spec.ts`: a real AIHUB application
 * with the BullMQ Speaking grading consumer enabled (outside `NODE_ENV=test`),
 * kept alive until the parent terminates it.
 */
describe('AIHUB shutdown grading worker', () => {
  it('runs the full Nest application until its parent terminates it', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SPEAKING_AUDIO_ASSET_STORAGE)
      .useValue({
        readObject: async () => ({
          blob: new Blob(['synthetic audio']),
          filename: 'audio.wav',
          contentType: 'audio/wav',
        }),
      })
      .compile();
    const app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => generateRequestId() }),
    );
    app.enableShutdownHooks(undefined, { useProcessExit: true });
    const appShutdown = (signal: string): Promise<void> => {
      return app.close().finally(() => {
        process.stderr.write(`shutdown ${signal} settled\n`);
      });
    };
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.on(signal, () => {
        process.stderr.write(`shutdown ${signal} began\n`);
        void appShutdown(signal).finally(() => process.exit(0));
      });
    }
    await app.init();
    const fastify = app.getHttpAdapter().getInstance();
    await fastify.ready();
    await app.listen(0, '127.0.0.1');
    // Windows has no catchable SIGTERM, and Jest's sandboxed `process` hides
    // IPC messages, so the parent asks for a graceful stop with a file.
    const stopFile = process.env['AIHUB_TEST_STOP_FILE'];
    if (stopFile !== undefined) {
      const poll = setInterval(() => {
        if (existsSync(stopFile)) {
          clearInterval(poll);
          process.emit('SIGTERM');
        }
      }, 100);
      poll.unref();
    }

    const address = fastify.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('AIHUB test app did not expose a port');
    }
    expect(address.port).toBeGreaterThan(0);
    process.stdout.write(`AIHUB_TEST_READY:${address.port}\n`);

    await new Promise<void>(() => undefined);
  }, 60_000);
});
