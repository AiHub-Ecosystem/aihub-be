import { Readable } from 'node:stream';

import type { S3Client } from '@aws-sdk/client-s3';
import sharp from 'sharp';

import { TASK1_SAMPLE_IMAGE_URL } from '@/catalog/operations/operation-catalog';
import { WRITING_CHART_MAX_BYTES } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.policy';
import { S3WritingChartImageReader } from './s3-writing-chart-image.reader';

const ASSET_ID = 'chart_01J00000000000000000000001';
const PUBLISHED_KEY = `writing-charts/${ASSET_ID}/published`;
const SANDBOX_URL = `https://s3.wispace.app/aihub-sandbox-writing-charts/${PUBLISHED_KEY}`;
const PROD_URL = `https://s3.wispace.app/aihub-writing-charts/${PUBLISHED_KEY}`;

async function validImage(format: 'jpeg' | 'png' | 'webp'): Promise<Buffer> {
  return sharp({
    create: {
      width: 2,
      height: 2,
      channels: 3,
      background: { r: 20, g: 80, b: 140 },
    },
  })
    [format]()
    .toBuffer();
}

function createReader(
  send = jest.fn(),
  overrides: {
    environment?: 'sandbox' | 'production';
    publicBucket?: string | undefined;
    publicBaseUrl?: string | undefined;
    noClient?: boolean;
  } = {},
) {
  const environment = overrides.environment ?? 'sandbox';
  const defaultBucket =
    environment === 'sandbox'
      ? 'aihub-sandbox-writing-charts'
      : 'aihub-writing-charts';
  return new S3WritingChartImageReader(undefined, {
    environment,
    ...(overrides.publicBucket === undefined
      ? { publicBucket: defaultBucket }
      : { publicBucket: overrides.publicBucket }),
    ...('publicBaseUrl' in overrides
      ? overrides.publicBaseUrl === undefined
        ? {}
        : { publicBaseUrl: overrides.publicBaseUrl }
      : { publicBaseUrl: 'https://s3.wispace.app' }),
    ...(overrides.noClient === true
      ? {}
      : {
          // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- minimal S3 mock
          client: { send } as unknown as Pick<S3Client, 'send'>,
        }),
  });
}

function stubGetAndHead(
  contentType: string,
  bytes: Buffer,
  options: {
    headLength?: number;
    getContentType?: string;
    etag?: string;
    bodyChunks?: readonly Buffer[];
    onDestroy?: () => void;
  } = {},
) {
  const size = options.headLength ?? bytes.byteLength;
  const etag = options.etag ?? '"chart-etag"';
  return jest.fn(async (raw: unknown) => {
    const command = raw as {
      readonly constructor: { readonly name: string };
      readonly input: Record<string, unknown>;
    };
    if (command.constructor.name === 'HeadObjectCommand') {
      return {
        ContentType: contentType,
        ContentLength: size,
        ETag: etag,
      };
    }
    const stream = Readable.from(options.bodyChunks ?? [bytes]);
    if (options.onDestroy !== undefined) {
      const originalDestroy = stream.destroy.bind(stream);
      stream.destroy = (error?: Error) => {
        options.onDestroy?.();
        return originalDestroy(error);
      };
    }
    return {
      ContentType: options.getContentType ?? contentType,
      ContentRange: `bytes 0-${size - 1}/${size}`,
      ContentLength: size,
      ETag: etag,
      Body: stream,
    };
  });
}

const PUBLISHED_REF = {
  kind: 'uploaded_chart' as const,
  environment: 'sandbox' as const,
  key: PUBLISHED_KEY,
  assetId: ASSET_ID,
};
const SHARED_TASK1_KEY = 'ca95bd4ab522946d';

describe('S3WritingChartImageReader', () => {
  it('resolves published chart URLs for the matching environment and single-segment ielts-task1 keys in both environments', () => {
    const sandbox = createReader();
    expect(sandbox.resolveReference(SANDBOX_URL, 'sandbox')).toEqual(
      PUBLISHED_REF,
    );
    expect(
      sandbox.resolveReference(`${SANDBOX_URL}/gen-1_a`, 'sandbox'),
    ).toEqual({
      kind: 'uploaded_chart',
      environment: 'sandbox',
      key: `${PUBLISHED_KEY}/gen-1_a`,
      assetId: ASSET_ID,
    });
    expect(sandbox.resolveReference(TASK1_SAMPLE_IMAGE_URL, 'sandbox')).toEqual(
      {
        kind: 'shared_task1',
        environment: 'sandbox',
        key: SHARED_TASK1_KEY,
      },
    );

    const prod = createReader(jest.fn(), { environment: 'production' });
    expect(prod.resolveReference(PROD_URL, 'production')).toEqual({
      kind: 'uploaded_chart',
      environment: 'production',
      key: PUBLISHED_KEY,
      assetId: ASSET_ID,
    });
    expect(prod.resolveReference(SANDBOX_URL, 'production')).toBeUndefined();
    expect(prod.resolveReference(TASK1_SAMPLE_IMAGE_URL, 'production')).toEqual(
      {
        kind: 'shared_task1',
        environment: 'production',
        key: SHARED_TASK1_KEY,
      },
    );

    const rejected = [
      PROD_URL,
      'https://images.example/aihub-sandbox-writing-charts/' + PUBLISHED_KEY,
      'https://s3.wispace.app.evil.example/aihub-sandbox-writing-charts/' +
        PUBLISHED_KEY,
      'https://evil-s3.wispace.app/aihub-sandbox-writing-charts/' +
        PUBLISHED_KEY,
      'http://s3.wispace.app/aihub-sandbox-writing-charts/' + PUBLISHED_KEY,
      'https://user:pass@s3.wispace.app/aihub-sandbox-writing-charts/' +
        PUBLISHED_KEY,
      'https://s3.wispace.app:443/aihub-sandbox-writing-charts/' +
        PUBLISHED_KEY,
      `${SANDBOX_URL}?token=leak`,
      `${SANDBOX_URL}?`,
      `${SANDBOX_URL}#frag`,
      `${SANDBOX_URL}#`,
      `https://s3.wispace.app/aihub-sandbox-writing-charts/writing-charts/../${PUBLISHED_KEY}`,
      `https://s3.wispace.app/aihub-sandbox-writing-charts/writing-charts/%2e%2e/${PUBLISHED_KEY}`,
      `https://s3.wispace.app/aihub-sandbox-writing-charts/writing-charts\\${ASSET_ID}\\published`,
      `https://s3.wispace.app/aihub-sandbox-writing-charts/writing-charts/${ASSET_ID}/staging`,
      'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/sample.webm',
      `https://s3.wispace.app/ielts-task1/${SHARED_TASK1_KEY}/nested`,
      `https://s3.wispace.app/ielts-task1/${SHARED_TASK1_KEY}a`,
      `https://s3.wispace.app/ielts-task1/${SHARED_TASK1_KEY.slice(0, 15)}`,
      `https://s3.wispace.app/ielts-task1/${SHARED_TASK1_KEY.toUpperCase()}`,
      `https://s3.wispace.app/ielts-task1/${SHARED_TASK1_KEY.slice(0, 15)}g`,
      `https://s3.wispace.app/ielts-task1/${SHARED_TASK1_KEY}?x=1`,
      `https://s3.wispace.app/ielts-task1/${SHARED_TASK1_KEY}#x`,
      `https://s3.wispace.app/ielts-task1/../aihub-sandbox-writing-charts/${PUBLISHED_KEY}`,
      `https://s3.wispace.app/ielts-task1/%63${SHARED_TASK1_KEY.slice(1)}`,
      `https://s3.wispace.app/other-bucket/${SHARED_TASK1_KEY}`,
      `https://s3.wispace.app.evil.example/ielts-task1/${SHARED_TASK1_KEY}`,
      `https://user:pass@s3.wispace.app/ielts-task1/${SHARED_TASK1_KEY}`,
      `https://s3.wispace.app:443/ielts-task1/${SHARED_TASK1_KEY}`,
      `http://s3.wispace.app/ielts-task1/${SHARED_TASK1_KEY}`,
      ` ${SANDBOX_URL}`,
      '',
    ];
    for (const url of rejected) {
      expect(sandbox.resolveReference(url, 'sandbox')).toBeUndefined();
    }
    expect(sandbox.resolveReference(SANDBOX_URL, 'production')).toBeUndefined();
    expect(
      createReader(jest.fn(), { publicBaseUrl: undefined }).resolveReference(
        SANDBOX_URL,
        'sandbox',
      ),
    ).toBeUndefined();
    expect(
      createReader(jest.fn(), { publicBaseUrl: undefined }).resolveReference(
        TASK1_SAMPLE_IMAGE_URL,
        'sandbox',
      ),
    ).toBeUndefined();
  });

  it('reads single-segment ielts-task1 images from the shared bucket in both environments', async () => {
    const bytes = await validImage('png');
    for (const environment of ['sandbox', 'production'] as const) {
      const send = stubGetAndHead('image/png', bytes);
      const reader = createReader(send, { environment });
      const result = await reader.readPublishedObject({
        kind: 'shared_task1',
        environment,
        key: SHARED_TASK1_KEY,
      });
      expect(result).toEqual({ contentType: 'image/png', bytes });
      const commands = send.mock.calls.map(
        ([raw]) => raw as { readonly input: Record<string, unknown> },
      );
      expect(commands).toHaveLength(2);
      expect(commands[0]?.input).toMatchObject({
        Bucket: 'ielts-task1',
        Key: SHARED_TASK1_KEY,
      });
      expect(commands[1]?.input).toMatchObject({
        Bucket: 'ielts-task1',
        Key: SHARED_TASK1_KEY,
      });
    }
  });

  it.each([
    ['image/jpeg', 'jpeg'],
    ['image/png', 'png'],
    ['image/webp', 'webp'],
  ] as const)(
    'reads and signature-checks a valid %s chart object',
    async (contentType, format) => {
      const bytes = await validImage(format);
      const send = stubGetAndHead(contentType, bytes);
      const reader = createReader(send);
      const result = await reader.readPublishedObject(PUBLISHED_REF);
      expect(result).toEqual({ contentType, bytes });
      expect(send).toHaveBeenCalledTimes(2);
    },
  );

  it('refuses oversized objects before reading and while streaming', async () => {
    const headOnly = jest.fn().mockResolvedValue({
      ContentType: 'image/png',
      ContentLength: WRITING_CHART_MAX_BYTES + 1,
      ETag: '"too-big"',
    });
    const before = createReader(headOnly);
    await expect(
      before.readPublishedObject(PUBLISHED_REF),
    ).resolves.toBeUndefined();
    expect(headOnly).toHaveBeenCalledTimes(1);

    const png = await validImage('png');
    const destroyed = jest.fn();
    const overflowingSend = stubGetAndHead('image/png', png, {
      headLength: png.byteLength,
      bodyChunks: [png, Buffer.from([1, 2, 3])],
      onDestroy: destroyed,
    });
    const whileReading = createReader(overflowingSend);
    await expect(
      whileReading.readPublishedObject(PUBLISHED_REF),
    ).resolves.toBeUndefined();
    expect(destroyed).toHaveBeenCalled();
  });

  it('refuses disallowed, mismatched, and spoofed content types', async () => {
    const png = await validImage('png');
    const disallowed = createReader(
      jest.fn().mockResolvedValue({
        ContentType: 'image/svg+xml',
        ContentLength: 100,
        ETag: '"svg"',
      }),
    );
    await expect(
      disallowed.readPublishedObject(PUBLISHED_REF),
    ).resolves.toBeUndefined();

    const changedOnGet = createReader(
      stubGetAndHead('image/png', png, { getContentType: 'image/jpeg' }),
    );
    await expect(
      changedOnGet.readPublishedObject(PUBLISHED_REF),
    ).resolves.toBeUndefined();

    const spoofedPngAsJpeg = createReader(stubGetAndHead('image/jpeg', png));
    await expect(
      spoofedPngAsJpeg.readPublishedObject(PUBLISHED_REF),
    ).resolves.toBeUndefined();

    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const spoofedSvgAsPng = createReader(stubGetAndHead('image/png', svgBytes));
    await expect(
      spoofedSvgAsPng.readPublishedObject(PUBLISHED_REF),
    ).resolves.toBeUndefined();
  });

  it('returns undefined on NotFound and 503 on storage outage or misconfiguration', async () => {
    const notFoundError = Object.assign(new Error('not found'), {
      name: 'NotFound',
      $metadata: { httpStatusCode: 404 },
    });
    const missing = createReader(jest.fn().mockRejectedValue(notFoundError));
    await expect(
      missing.readPublishedObject(PUBLISHED_REF),
    ).resolves.toBeUndefined();

    const outage = createReader(
      jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    );
    await expect(
      outage.readPublishedObject(PUBLISHED_REF),
    ).rejects.toMatchObject({
      code: 'WRITING_CHART_STORAGE_UNAVAILABLE',
      httpStatus: 503,
    });

    const wrongBucket = createReader(jest.fn(), {
      publicBucket: 'aihub-writing-charts',
    });
    await expect(
      wrongBucket.readPublishedObject(PUBLISHED_REF),
    ).rejects.toMatchObject({
      code: 'WRITING_CHART_STORAGE_UNAVAILABLE',
      httpStatus: 503,
    });

    const unconfigured = createReader(jest.fn(), { noClient: true });
    await expect(
      unconfigured.readPublishedObject(PUBLISHED_REF),
    ).rejects.toMatchObject({
      code: 'WRITING_CHART_STORAGE_UNAVAILABLE',
      httpStatus: 503,
    });
  });

  it('closes the stream when storage ignores the requested range', async () => {
    const png = await validImage('png');
    const body = Readable.from([png]);
    const reader = createReader(
      jest
        .fn()
        .mockResolvedValueOnce({
          ContentType: 'image/png',
          ContentLength: png.byteLength,
          ETag: '"chart-etag"',
        })
        .mockResolvedValueOnce({
          ContentType: 'image/png',
          ContentLength: png.byteLength,
          ETag: '"chart-etag"',
          Body: body,
        }),
    );
    await expect(
      reader.readPublishedObject(PUBLISHED_REF),
    ).rejects.toMatchObject({ code: 'WRITING_CHART_STORAGE_UNAVAILABLE' });
    expect(body.destroyed).toBe(true);
  });

  it('aborts a stalled body read when the caller signal times out', async () => {
    const png = await validImage('png');
    const controller = new AbortController();
    const send = jest.fn(async (raw: unknown) => {
      const command = raw as {
        readonly constructor: { readonly name: string };
      };
      if (command.constructor.name === 'HeadObjectCommand') {
        return {
          ContentType: 'image/png',
          ContentLength: png.byteLength,
          ETag: '"slow-etag"',
        };
      }
      const stalled = new Readable({ read() {} });
      return {
        ContentType: 'image/png',
        ContentRange: `bytes 0-${png.byteLength - 1}/${png.byteLength}`,
        ContentLength: png.byteLength,
        ETag: '"slow-etag"',
        Body: stalled,
      };
    });
    const reader = createReader(send);
    const pending = reader.readPublishedObject(
      PUBLISHED_REF,
      controller.signal,
    );
    controller.abort(
      Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
    );
    await expect(pending).rejects.toMatchObject({
      code: 'WRITING_CHART_STORAGE_UNAVAILABLE',
      httpStatus: 503,
      diagnostic: 'object_storage:deadline',
    });
  });
});
