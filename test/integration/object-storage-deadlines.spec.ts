import { once } from 'node:events';
import { type Server, createServer } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';

import {
  GetObjectCommand,
  HeadObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';

import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { S3AvatarStorage } from '@/modules/avatar/infrastructure/s3-avatar.storage';
import { createSeaweedFsS3Client } from '@/modules/secrets/infrastructure/seaweedfs-s3-client.factory';
import { S3SpeakingAudioAssetStorage } from '@/modules/speaking/audio/infrastructure/s3-speaking-audio-asset.storage';
import { S3WritingChartUploadStorage } from '@/modules/writing/chart-uploads/infrastructure/s3-writing-chart-upload.storage';
import { routeS3TransportToLocalStore } from '../support/s3/route-s3-transport';

function isTransportConfigUpdater(
  value: unknown,
): value is (this: unknown, key: string, value: unknown) => void {
  return typeof value === 'function';
}

function isTransportConfigReader(
  value: unknown,
): value is (this: unknown) => unknown {
  return typeof value === 'function';
}

describe('SeaweedFS S3 transport', () => {
  let server: Server;
  let client: S3Client;

  function createClient(
    workload: 'request' | 'operator' = 'request',
  ): S3Client {
    const address = server.address();
    if (address === null || typeof address === 'string')
      throw new Error('missing port');
    const configured = createSeaweedFsS3Client({
      workload,
      credentials: {
        accessKeyId: 'fake-access',
        secretAccessKey: 'fake-secret',
      },
    });
    if (configured === undefined) throw new Error('missing S3 client');
    // Route the real SDK transport to a local stub without relaxing the endpoint allowlist.
    return routeS3TransportToLocalStore(configured, {
      host: '127.0.0.1',
      port: address.port,
    });
  }

  function configureTransport(key: string, value: unknown): void {
    const handler = client.config.requestHandler;
    if (!('updateHttpClientConfig' in handler)) {
      throw new Error('expected Node HTTP handler');
    }
    const update: unknown = Reflect.get(handler, 'updateHttpClientConfig');
    if (!isTransportConfigUpdater(update)) {
      throw new Error('expected Node HTTP handler');
    }
    update.call(handler, key, value);
  }

  beforeEach(async () => {
    server = createServer(() => undefined);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    client = createClient();
  });

  afterEach(async () => {
    client?.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('fails a connected store that never answers instead of merely warning or retrying', async () => {
    configureTransport('requestTimeout', 80);
    const started = performance.now();
    await expect(
      new S3AvatarStorage(client, {
        bucket: 'aihub-user-assets',
      }).describeStagingObject(
        'users/usr_test/avatar/ava_test/original',
        AbortSignal.timeout(1_500),
      ),
    ).rejects.toMatchObject({
      httpStatus: 503,
      diagnostic: 'object_storage:request_timeout',
      cause: {
        name: 'TimeoutError',
        code: 'ETIMEDOUT',
        $metadata: { attempts: 1 },
      },
    });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('bounds a connection that never finishes resolving', async () => {
    client.middlewareStack.remove('localStorageStub');
    configureTransport('connectionTimeout', 80);
    configureTransport(
      'httpsAgent',
      new HttpsAgent({ lookup: () => undefined }),
    );
    const failure: unknown = await new S3AvatarStorage(client, {
      bucket: 'aihub-user-assets',
    })
      .describeStagingObject(
        'users/usr_test/avatar/ava_test/original',
        AbortSignal.timeout(1_500),
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(failure).toMatchObject({
      httpStatus: 503,
      diagnostic: 'object_storage:connection_timeout',
      cause: {
        name: 'TimeoutError',
        $metadata: { attempts: 1 },
      },
    });
    if (!isRecord(failure) || !isRecord(failure['cause'])) {
      throw new Error('expected a timeout cause');
    }
    expect(failure['cause']['message']).toContain(
      'did not establish a connection',
    );
  });

  it('fails a refused connection immediately with a retryable 503', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(
      new S3AvatarStorage(client, {
        bucket: 'aihub-user-assets',
      }).describeStagingObject(
        'users/usr_test/avatar/ava_test/original',
        AbortSignal.timeout(1_500),
      ),
    ).rejects.toMatchObject({
      httpStatus: 503,
      retryable: true,
      diagnostic: 'object_storage:connection_refused',
    });
    expect(await getMetrics()).toContain(
      'aihub_object_storage_failures_total{reason="connection_refused"}',
    );
  });

  it.each(['request', 'operator'] as const)(
    'uses the %s budget without automatic retries',
    async (workload) => {
      client.destroy();
      client = createClient(workload);
      server.on('request', (_request, response) => response.end());
      await client.send(new HeadObjectCommand({ Bucket: 'test', Key: 'test' }));
      const handler = client.config.requestHandler;
      if (!('httpHandlerConfigs' in handler)) {
        throw new Error('expected Node HTTP handler');
      }
      const readConfig: unknown = Reflect.get(handler, 'httpHandlerConfigs');
      if (!isTransportConfigReader(readConfig)) {
        throw new Error('expected Node HTTP handler');
      }
      const config: unknown = readConfig.call(handler);
      if (!isRecord(config)) throw new Error('expected HTTP handler settings');
      expect(config).toMatchObject({
        connectionTimeout: workload === 'request' ? 1_000 : 3_000,
        requestTimeout: workload === 'request' ? 5_000 : 30_000,
        throwOnRequestTimeout: true,
      });
      expect(config['httpAgent']).toHaveProperty('maxSockets', 16);
      expect(config['httpsAgent']).toHaveProperty('maxSockets', 16);
      expect(await client.config.maxAttempts()).toBe(1);
    },
  );

  it('bounds the body read even after the store has returned its headers', async () => {
    server.on('request', (request, response) => {
      response.writeHead(request.method === 'HEAD' ? 200 : 206, {
        'Content-Length': '100',
        ETag: '"version"',
        'Content-Type': 'image/png',
        'Content-Range': 'bytes 0-99/100',
      });
      if (request.method === 'HEAD') response.end();
      else response.write('a');
    });
    const adapter = new S3WritingChartUploadStorage(client, {
      environment: 'sandbox',
      stagingBucket: 'aihub-sandbox-writing-chart-staging',
    });
    await expect(
      adapter.inspectObject(
        {
          environment: 'sandbox',
          stagingKey: 'writing-charts/chart_01J00000000000000000000001/staging',
          byteSize: 100,
        },
        AbortSignal.timeout(100),
      ),
    ).rejects.toMatchObject({
      httpStatus: 503,
      diagnostic: 'object_storage:deadline',
    });
  });

  it('fails fast instead of queueing after the shared socket budget is exhausted', async () => {
    let connected = 0;
    let ready: () => void = () => undefined;
    const occupied = new Promise<void>((resolve) => {
      ready = resolve;
    });
    server.on('request', () => {
      if (++connected === 16) ready();
    });
    const calls = Array.from({ length: 16 }, () =>
      client.send(new HeadObjectCommand({ Bucket: 'test', Key: 'test' })),
    );
    const settled = Promise.allSettled(calls);
    try {
      await occupied;
      const started = performance.now();
      const failure = await client
        .send(new HeadObjectCommand({ Bucket: 'test', Key: 'overflow' }))
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(failure).toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Object storage bulkhead exhausted',
        retryable: false,
        diagnostic: 'object_storage:bulkhead_exhausted',
      });
      expect(AppError.toEnvelope(failure, 'req-bulkhead')).toEqual({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
          request_id: 'req-bulkhead',
          retryable: false,
        },
      });
      await expect(
        new S3AvatarStorage(client, {
          bucket: 'aihub-user-assets',
        }).describeStagingObject(
          'users/usr_test/avatar/ava_test/original',
          AbortSignal.timeout(1_500),
        ),
      ).rejects.toMatchObject({
        httpStatus: 503,
        retryable: true,
        diagnostic: 'object_storage:bulkhead_exhausted',
      });
      expect(performance.now() - started).toBeLessThan(100);
      expect(await getMetrics()).toContain(
        'aihub_object_storage_queued_requests 0',
      );
      expect(await getMetrics()).toContain(
        'aihub_object_storage_failures_total{reason="bulkhead_exhausted"} 1',
      );
    } finally {
      server.closeAllConnections();
      await settled;
    }
    expect((await settled).every((call) => call.status === 'rejected')).toBe(
      true,
    );
  });

  it('does not consume S3 capacity to create a presigned URL', async () => {
    let connected = 0;
    let resolveConnections: () => void = () => undefined;
    const allConnections = new Promise<void>((resolve) => {
      resolveConnections = resolve;
    });
    server.on('request', () => {
      if (++connected === 16) resolveConnections();
    });
    const calls = Array.from({ length: 16 }, () =>
      client.send(new HeadObjectCommand({ Bucket: 'test', Key: 'test' })),
    );
    const settled = Promise.allSettled(calls);

    try {
      await allConnections;
      const upload = await new S3AvatarStorage(client, {
        bucket: 'aihub-user-assets',
      }).createUploadUrl({
        objectKey:
          'users/usr_test/avatar/ava_01J00000000000000000000001/original',
        contentType: 'image/png',
      });
      expect(new URL(upload.url).searchParams.has('X-Amz-Signature')).toBe(
        true,
      );
      expect(connected).toBe(16);
    } finally {
      server.closeAllConnections();
      await settled;
    }
  });

  it('holds S3 capacity until a GetObject response body settles', async () => {
    let blockedHeads = 0;
    let resolveBlockedHeads: () => void = () => undefined;
    const allBlockedHeads = new Promise<void>((resolve) => {
      resolveBlockedHeads = resolve;
    });
    let finishObjectBody: () => void = () => undefined;
    server.on('request', (request, response) => {
      if (request.method === 'GET') {
        response.writeHead(200, {
          'Content-Length': '1',
          ETag: '"version"',
          'Content-Type': 'image/png',
        });
        response.flushHeaders();
        finishObjectBody = () => response.end('x');
        return;
      }
      if (request.method === 'HEAD' && ++blockedHeads <= 15) {
        if (blockedHeads === 15) resolveBlockedHeads();
        return;
      }
      response.writeHead(200, { 'Content-Length': '0', ETag: '"version"' });
      response.end();
    });

    const object = await client.send(
      new GetObjectCommand({ Bucket: 'test', Key: 'streaming' }),
    );
    if (object.Body === undefined) throw new Error('missing GetObject body');
    const objectBytes = object.Body.transformToByteArray();
    const stalledHeads = Array.from({ length: 15 }, () =>
      client.send(new HeadObjectCommand({ Bucket: 'test', Key: 'stalled' })),
    );
    const settled = Promise.allSettled(stalledHeads);

    try {
      await allBlockedHeads;
      const rejectedAt = performance.now();
      await expect(
        client.send(new HeadObjectCommand({ Bucket: 'test', Key: 'overflow' })),
      ).rejects.toMatchObject({
        diagnostic: 'object_storage:bulkhead_exhausted',
      });
      expect(performance.now() - rejectedAt).toBeLessThan(100);

      finishObjectBody();
      await expect(objectBytes).resolves.toEqual(Uint8Array.of(120));
      await new Promise<void>((resolve) => setImmediate(resolve));
      await expect(
        client.send(
          new HeadObjectCommand({ Bucket: 'test', Key: 'after-body' }),
        ),
      ).resolves.toMatchObject({ ETag: '"version"' });
    } finally {
      finishObjectBody();
      server.closeAllConnections();
      await settled;
    }
  });

  it.each(['avatar', 'speaking', 'writing'] as const)(
    '%s stops at the caller deadline and returns a safe retryable error',
    async (kind) => {
      const signal = AbortSignal.abort(
        new DOMException('expired', 'TimeoutError'),
      );
      const operation =
        kind === 'avatar'
          ? new S3AvatarStorage(client, {
              bucket: 'aihub-user-assets',
            }).describeStagingObject(
              'users/usr_test/avatar/ava_test/original',
              signal,
            )
          : kind === 'speaking'
            ? new S3SpeakingAudioAssetStorage(client, {
                sandboxBucket: 'aihub-sandbox-speaking-recordings',
              }).describeObject(
                {
                  environment: 'sandbox',
                  objectKey:
                    'orgs/org_01J00000000000000000000001/speaking/aud_01J00000000000000000000001/original',
                },
                signal,
              )
            : new S3WritingChartUploadStorage(client, {
                environment: 'sandbox',
                stagingBucket: 'aihub-sandbox-writing-chart-staging',
              }).inspectObject(
                {
                  environment: 'sandbox',
                  stagingKey:
                    'writing-charts/chart_01J00000000000000000000001/staging',
                  byteSize: 100,
                },
                signal,
              );
      await expect(operation).rejects.toMatchObject({
        httpStatus: 503,
        retryable: true,
        // The hint is spread over [1 s, 2 s) (#1352).
        retryAfterMs: expect.closeTo(1_499.5, -3) as unknown,
        diagnostic: 'object_storage:deadline',
      });
    },
  );
});
