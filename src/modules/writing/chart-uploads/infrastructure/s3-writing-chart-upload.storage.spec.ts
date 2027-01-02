import { createServer } from 'node:http';
import { Readable } from 'node:stream';

import {
  PutObjectCommand,
  S3Client,
  type S3Client as S3ClientType,
} from '@aws-sdk/client-s3';

import { registry } from '@/common/observability/metrics/registry';
import { createSeaweedFsS3Client } from '@/modules/secrets/infrastructure/seaweedfs-s3-client.factory';
import { WRITING_CHART_MAX_BYTES } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.policy';
import { S3WritingChartUploadStorage } from './s3-writing-chart-upload.storage';

const STAGING_KEY = 'writing-charts/chart_01J00000000000000000000001/staging';
const PUBLISHED_KEY =
  'writing-charts/chart_01J00000000000000000000001/published';

function createStorage(send = jest.fn().mockResolvedValue({}), overrides = {}) {
  return new S3WritingChartUploadStorage(
    createSeaweedFsS3Client({
      credentials: { accessKeyId: 'access', secretAccessKey: 'secret' },
    }),
    {
      environment: 'sandbox',
      stagingBucket: 'aihub-sandbox-writing-chart-staging',
      publicBucket: 'aihub-sandbox-writing-charts',
      publicBaseUrl: 'https://s3.wispace.app',
      // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- the double cast keeps the fixture's minimal client typed
      client: { send } as unknown as Pick<S3ClientType, 'send'>,
      ...overrides,
    },
  );
}

function stagingGetMock(
  size: number,
  body: unknown,
  getEtag = '"verified-etag"',
) {
  return jest.fn().mockImplementation(async (raw: unknown) => {
    const command = raw as {
      readonly constructor: { readonly name: string };
    };
    if (command.constructor.name === 'HeadObjectCommand') {
      return {
        ContentType: 'image/png',
        ContentLength: size,
        ETag: '"verified-etag"',
      };
    }
    return {
      ETag: getEtag,
      ContentRange: `bytes 0-${size - 1}/${size}`,
      ContentLength: size,
      Body: body,
    };
  });
}

describe('S3WritingChartUploadStorage contract', () => {
  it('signs a five-minute POST policy for the exact declared size and type', async () => {
    const adapter = createStorage();
    const grant = await adapter.createUploadUrl({
      environment: 'sandbox',
      stagingKey: STAGING_KEY,
      contentType: 'image/png',
      byteSize: 1_024,
    });
    const url = new URL(grant.url);
    expect(url.hostname).toBe('s3.wispace.app');
    expect(url.pathname).toContain('/aihub-sandbox-writing-chart-staging');
    const encodedPolicy = grant.fields['Policy'];
    expect(encodedPolicy).toBeDefined();
    const policy = JSON.parse(
      Buffer.from(encodedPolicy ?? '', 'base64').toString('utf8'),
    ) as { conditions: unknown[]; expiration: string };
    expect(grant.fields['bucket']).toBe('aihub-sandbox-writing-chart-staging');
    expect(grant.fields['key']).toBe(STAGING_KEY);
    expect(grant.fields['Content-Type']).toBe('image/png');
    expect(policy.conditions).toContainEqual([
      'content-length-range',
      1_024,
      1_024,
    ]);
    expect(policy.conditions).toContainEqual({ 'Content-Type': 'image/png' });
    expect(Date.parse(policy.expiration)).toBeGreaterThan(
      Date.now() + 4 * 60_000,
    );
    expect(Date.parse(policy.expiration)).toBeLessThanOrEqual(
      grant.expiresAt.getTime() + 1_000,
    );
  });

  it('reads one bounded, ETag-matched object from private staging', async () => {
    const image = Buffer.alloc(160_000, 0x61);
    const send = jest.fn().mockImplementation(async (raw: unknown) => {
      const command = raw as {
        readonly constructor: { readonly name: string };
        readonly input: {
          readonly IfMatch?: string;
          readonly Range?: string;
          readonly Bucket?: string;
          readonly Key?: string;
        };
      };
      if (command.constructor.name === 'HeadObjectCommand') {
        return {
          ContentType: 'image/png',
          ContentLength: image.length,
          ETag: '"verified-etag"',
        };
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(command.input.Range ?? '');
      if (
        command.constructor.name !== 'GetObjectCommand' ||
        command.input.IfMatch !== '"verified-etag"' ||
        match === null
      ) {
        throw new Error('unexpected storage command');
      }
      const start = Number(match[1]);
      const end = Number(match[2]);
      const bytes = image.subarray(start, end + 1);
      return {
        ETag: '"verified-etag"',
        ContentRange: `bytes ${start}-${end}/${image.length}`,
        ContentLength: bytes.length,
        Body: { transformToByteArray: async () => bytes },
      };
    });
    const adapter = createStorage(send);

    const object = await adapter.inspectObject({
      environment: 'sandbox',
      stagingKey: STAGING_KEY,
      byteSize: image.length,
    });

    expect(object).toMatchObject({
      contentType: 'image/png',
      byteSize: image.length,
      bytes: image,
    });
    expect(send).toHaveBeenCalledTimes(2);
    const commands = send.mock.calls.map(
      ([command]) =>
        command as {
          constructor: { readonly name: string };
          input: Record<string, unknown>;
        },
    );
    expect(commands.map(({ constructor }) => constructor.name)).toEqual(
      expect.arrayContaining(['HeadObjectCommand', 'GetObjectCommand']),
    );
    expect(commands.map(({ input }) => input)).toContainEqual(
      expect.objectContaining({
        Bucket: 'aihub-sandbox-writing-chart-staging',
        Key: STAGING_KEY,
        Range: `bytes=0-${image.length - 1}`,
        IfMatch: '"verified-etag"',
      }),
    );
  });

  it('does not download a staging object larger than the upload limit', async () => {
    const send = jest.fn().mockResolvedValue({
      ContentType: 'image/png',
      ContentLength: WRITING_CHART_MAX_BYTES + 1,
      ETag: '"oversized"',
    });
    const adapter = createStorage(send);

    await expect(
      adapter.inspectObject({
        environment: 'sandbox',
        stagingKey: STAGING_KEY,
        byteSize: WRITING_CHART_MAX_BYTES + 1,
      }),
    ).resolves.toMatchObject({
      contentType: 'image/png',
      byteSize: WRITING_CHART_MAX_BYTES + 1,
      bytes: new Uint8Array(),
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('destroys a stalled staging stream on deadline and counts the failure once', async () => {
    const controller = new AbortController();
    const size = 2_048;
    const body = new Readable({ read() {} });
    const destroy = jest.spyOn(body, 'destroy');
    const send = stagingGetMock(size, body);
    const metric = registry.getSingleMetric(
      'aihub_object_storage_failures_total',
    );
    const before =
      (await metric?.get())?.values.find(
        (entry) => entry.labels['reason'] === 'deadline',
      )?.value ?? 0;

    const adapter = createStorage(send);
    const pending = adapter.inspectObject(
      {
        environment: 'sandbox',
        stagingKey: STAGING_KEY,
        byteSize: size,
      },
      controller.signal,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort(
      Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
    );

    await expect(pending).rejects.toMatchObject({
      code: 'WRITING_CHART_STORAGE_UNAVAILABLE',
      diagnostic: 'object_storage:deadline',
      retryable: true,
    });
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(body.destroyed).toBe(true);
    const after =
      (await metric?.get())?.values.find(
        (entry) => entry.labels['reason'] === 'deadline',
      )?.value ?? 0;
    expect(after - before).toBe(1);
  });

  it('aborts a stalled transformToByteArray body read and destroys it on caller cancel', async () => {
    const controller = new AbortController();
    const size = 1_024;
    const destroy = jest.fn();
    const send = stagingGetMock(size, {
      transformToByteArray: () => new Promise<Uint8Array>(() => undefined),
      destroy,
    });

    const adapter = createStorage(send);
    const pending = adapter.inspectObject(
      {
        environment: 'sandbox',
        stagingKey: STAGING_KEY,
        byteSize: size,
      },
      controller.signal,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort(
      Object.assign(new Error('cancelled'), { name: 'AbortError' }),
    );

    await expect(pending).rejects.toMatchObject({
      code: 'WRITING_CHART_STORAGE_UNAVAILABLE',
      diagnostic: 'object_storage:cancelled',
      retryable: true,
    });
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('stops and destroys a staging stream that exceeds its declared size', async () => {
    const size = 16;
    const destroy = jest.fn();
    const body = new Readable({
      read() {
        this.push(Buffer.alloc(size + 1, 0x61));
        this.push(null);
      },
      destroy(error, callback) {
        destroy();
        callback(error);
      },
    });
    const send = stagingGetMock(size, body);

    await expect(
      createStorage(send).inspectObject({
        environment: 'sandbox',
        stagingKey: STAGING_KEY,
        byteSize: size,
      }),
    ).rejects.toMatchObject({
      code: 'WRITING_CHART_STORAGE_UNAVAILABLE',
      diagnostic: 'object_storage:unavailable',
    });
    expect(destroy).toHaveBeenCalled();
  });

  it('destroys the response body when GET metadata fails verification', async () => {
    const size = 64;
    const body = new Readable({ read() {} });
    const destroy = jest.spyOn(body, 'destroy');
    const send = stagingGetMock(size, body, '"other-etag"');

    await expect(
      createStorage(send).inspectObject({
        environment: 'sandbox',
        stagingKey: STAGING_KEY,
        byteSize: size,
      }),
    ).rejects.toMatchObject({
      code: 'WRITING_CHART_STORAGE_UNAVAILABLE',
    });
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(body.destroyed).toBe(true);
  });

  it('publishes only prepared bytes to the environment-isolated public bucket', async () => {
    const send = jest.fn(async (_command: unknown) => ({}));
    const adapter = createStorage(send);
    const bytes = Buffer.from('re-encoded-chart');

    await adapter.publishObject({
      environment: 'sandbox',
      stagingKey: STAGING_KEY,
      publishedKey: PUBLISHED_KEY,
      contentType: 'image/webp',
      bytes,
    });

    const command = send.mock.calls[0]?.[0];
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command).toMatchObject({
      input: {
        Bucket: 'aihub-sandbox-writing-charts',
        Key: PUBLISHED_KEY,
        Body: bytes,
        ContentLength: bytes.byteLength,
        ContentType: 'image/webp',
        ContentDisposition: 'inline',
      },
    });
    const url = adapter.publicUrl({
      environment: 'sandbox',
      publishedKey: PUBLISHED_KEY,
    });
    expect(url).toBe(
      `https://s3.wispace.app/aihub-sandbox-writing-charts/${PUBLISHED_KEY}`,
    );
    expect(url).not.toContain('?');
    expect(() =>
      adapter.publicUrl({
        environment: 'production',
        publishedKey: PUBLISHED_KEY,
      }),
    ).toThrow('Writing chart storage is unavailable');
  });

  it('uses the Production public bucket in shared-host URLs', () => {
    const adapter = createStorage(jest.fn(), {
      environment: 'production',
      stagingBucket: 'aihub-writing-chart-staging',
      publicBucket: 'aihub-writing-charts',
    });

    expect(
      adapter.publicUrl({
        environment: 'production',
        publishedKey: PUBLISHED_KEY,
      }),
    ).toBe(`https://s3.wispace.app/aihub-writing-charts/${PUBLISHED_KEY}`);
  });

  it('rejects shared media buckets and public origins other than the configured S3 host', async () => {
    for (const options of [
      { publicBucket: 'aihub-user-assets' },
      { publicBaseUrl: undefined },
      { publicBaseUrl: 'https://charts.aihubproduction.com' },
      { publicBaseUrl: 'https://media.wispace.app' },
      { publicBaseUrl: 'https://s3.wispace.app/charts' },
      { publicBaseUrl: 'https://s3.wispace.app:8443' },
      { publicBaseUrl: 'http://s3.wispace.app' },
    ]) {
      const adapter = createStorage(jest.fn().mockResolvedValue({}), options);
      await expect(
        adapter.createUploadUrl({
          environment: 'sandbox',
          stagingKey: STAGING_KEY,
          contentType: 'image/png',
          byteSize: 100,
        }),
      ).rejects.toMatchObject({ code: 'WRITING_CHART_STORAGE_UNAVAILABLE' });
    }
  });

  it.each([
    ['longer than 1024 characters', `writing-charts/${'a'.repeat(1_025)}`],
    ['traversal', 'writing-charts/../chart_01J00000000000000000000001/staging'],
    ['whitespace', 'writing-charts/chart_01J00000000000000000000001 /staging'],
    ['query', `${STAGING_KEY}?x`],
    ['fragment', `${STAGING_KEY}#x`],
  ])('refuses a key that is %s', async (_reason, stagingKey) => {
    await expect(
      createStorage().createUploadUrl({
        environment: 'sandbox',
        stagingKey,
        contentType: 'image/png',
        byteSize: 100,
      }),
    ).rejects.toMatchObject({ code: 'WRITING_CHART_STORAGE_UNAVAILABLE' });
  });

  it('checks and deletes only the exact published object through the S3 HTTP boundary', async () => {
    const requests: { method: string | undefined; path: string | undefined }[] =
      [];
    let present = true;
    const server = createServer((request, response) => {
      requests.push({ method: request.method, path: request.url });
      if (request.method === 'HEAD') {
        response.statusCode = present ? 200 : 404;
        response.end();
        return;
      }
      if (request.method === 'DELETE') {
        present = false;
        response.statusCode = 204;
        response.end();
        return;
      }
      response.statusCode = 405;
      response.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('S3 HTTP stub did not bind');
    }
    const client = new S3Client({
      endpoint: `http://127.0.0.1:${address.port}`,
      forcePathStyle: true,
      region: 'us-east-1',
      credentials: { accessKeyId: 'access', secretAccessKey: 'secret' },
      maxAttempts: 1,
    });
    const adapter = new S3WritingChartUploadStorage(client, {
      environment: 'sandbox',
      stagingBucket: 'aihub-sandbox-writing-chart-staging',
      publicBucket: 'aihub-sandbox-writing-charts',
      publicBaseUrl: 'https://s3.wispace.app',
    });

    try {
      await expect(
        adapter.deletePublishedObjectIfPresent({
          environment: 'sandbox',
          publishedKey: PUBLISHED_KEY,
        }),
      ).resolves.toBe('deleted');
      await expect(
        adapter.deletePublishedObjectIfPresent({
          environment: 'sandbox',
          publishedKey: PUBLISHED_KEY,
        }),
      ).resolves.toBe('already_absent');

      expect(requests.map(({ method }) => method)).toEqual([
        'HEAD',
        'DELETE',
        'HEAD',
      ]);
      expect(
        requests.map(
          ({ path }) => new URL(path ?? '/', 'http://stub').pathname,
        ),
      ).toEqual([
        '/aihub-sandbox-writing-charts/writing-charts/chart_01J00000000000000000000001/published',
        '/aihub-sandbox-writing-charts/writing-charts/chart_01J00000000000000000000001/published',
        '/aihub-sandbox-writing-charts/writing-charts/chart_01J00000000000000000000001/published',
      ]);
    } finally {
      client.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
