import {
  GetObjectCommand,
  HeadObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';

import { AppError } from '@/common/errors/app-error';
import { hasCompleteRasterImageContainer } from '@/common/image/raster-image';
import {
  objectStorageNotFound,
  objectStorageSignal,
  objectStorageUnavailable,
} from '@/modules/secrets/public/object-storage';
import { WRITING_CHART_MAX_BYTES } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.policy';
import {
  type WritingChartContentType,
  type WritingChartEnvironment,
  isWritingChartAssetId,
  isWritingChartContentType,
  isWritingChartEnvironment,
} from '@/modules/writing/chart-uploads/domain/writing-chart-upload';
import type {
  WritingEmbedChartImageObject,
  WritingEmbedChartImageRef,
  WritingEmbedChartImageStoragePort,
} from '@/modules/writing/grading/application/embed-session/writing-embed-image.port';
import { WRITING_EXERCISE_IMAGE_URL_MAX_LENGTH } from '@/modules/writing/grading/domain/writing-policy-vocabulary';
import { isChartKey, validBaseUrl } from './s3-writing-chart-upload.support';
import {
  SHARED_TASK1_CHART_BUCKET,
  WRITING_CHART_BUCKETS,
} from './writing-chart-storage.policy';

const SHARED_TASK1_CHART_KEY_PATTERN = /^[0-9a-f]{16}$/u;

type S3ClientPort = Pick<S3Client, 'send'>;

export interface S3WritingChartImageReaderOptions {
  readonly environment: WritingChartEnvironment;
  readonly publicBucket?: string;
  readonly publicBaseUrl?: string;
  readonly client?: S3ClientPort;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof (value as Record<symbol, unknown>)[Symbol.asyncIterator] ===
      'function'
  );
}

function destroyStream(body: unknown): void {
  if (
    typeof body === 'object' &&
    body !== null &&
    'destroy' in body &&
    typeof (body as { destroy?: unknown }).destroy === 'function'
  ) {
    (body as { destroy: () => void }).destroy();
  }
}

export class S3WritingChartImageReader
  implements WritingEmbedChartImageStoragePort
{
  private readonly client: S3ClientPort | undefined;
  private readonly environment: WritingChartEnvironment;
  private readonly publicBucket: string | undefined;
  private readonly publicBaseUrl: URL | undefined;

  constructor(
    sharedClient: S3Client | undefined,
    options: S3WritingChartImageReaderOptions,
  ) {
    this.client = options.client ?? sharedClient;
    this.environment = options.environment;
    const buckets = WRITING_CHART_BUCKETS[options.environment];
    this.publicBucket =
      options.publicBucket === buckets.public
        ? options.publicBucket
        : undefined;
    this.publicBaseUrl = validBaseUrl(options.publicBaseUrl);
  }

  resolveReference(
    imageUrl: string,
    environment: string,
  ): WritingEmbedChartImageRef | undefined {
    if (
      !isWritingChartEnvironment(environment) ||
      environment !== this.environment ||
      this.publicBaseUrl === undefined
    ) {
      return undefined;
    }
    if (
      imageUrl.length === 0 ||
      imageUrl.length > WRITING_EXERCISE_IMAGE_URL_MAX_LENGTH ||
      imageUrl.trim() !== imageUrl ||
      /\s/u.test(imageUrl) ||
      imageUrl.includes('?') ||
      imageUrl.includes('#') ||
      imageUrl.includes('\\') ||
      imageUrl.includes('%')
    ) {
      return undefined;
    }
    const authority = /^https:\/\/([^/?#]*)/iu.exec(imageUrl)?.[1];
    if (
      authority === undefined ||
      authority.includes('@') ||
      authority.includes(':')
    ) {
      return undefined;
    }
    let parsed: URL;
    try {
      parsed = new URL(imageUrl);
    } catch {
      return undefined;
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin !== this.publicBaseUrl.origin ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.port !== '' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return undefined;
    }
    const pathStart = imageUrl.indexOf('/', 'https://'.length);
    if (pathStart < 0) return undefined;
    const rawPath = imageUrl.slice(pathStart);
    if (rawPath !== parsed.pathname) return undefined;

    const sharedPrefix = `${this.publicBaseUrl.pathname}${SHARED_TASK1_CHART_BUCKET}/`;
    if (rawPath.startsWith(sharedPrefix)) {
      const key = rawPath.slice(sharedPrefix.length);
      return SHARED_TASK1_CHART_KEY_PATTERN.test(key)
        ? { kind: 'shared_task1', environment, key }
        : undefined;
    }

    const bucket = WRITING_CHART_BUCKETS[environment].public;
    const bucketPrefix = `${this.publicBaseUrl.pathname}${bucket}/`;
    if (!rawPath.startsWith(bucketPrefix)) return undefined;
    const key = rawPath.slice(bucketPrefix.length);
    if (!isChartKey(key, 'published')) return undefined;
    const assetId = key.split('/')[1];
    if (assetId === undefined || !isWritingChartAssetId(assetId)) {
      return undefined;
    }
    return { kind: 'uploaded_chart', environment, key, assetId };
  }

  async readPublishedObject(
    ref: WritingEmbedChartImageRef,
    signal: AbortSignal = objectStorageSignal(),
  ): Promise<WritingEmbedChartImageObject | undefined> {
    if (ref.environment !== this.environment) return undefined;
    const validKey =
      ref.kind === 'shared_task1'
        ? SHARED_TASK1_CHART_KEY_PATTERN.test(ref.key)
        : isChartKey(ref.key, 'published') &&
          isWritingChartAssetId(ref.assetId);
    if (!validKey) return undefined;
    const client = this.client;
    const bucket =
      ref.kind === 'shared_task1'
        ? SHARED_TASK1_CHART_BUCKET
        : this.publicBucket;
    if (
      client === undefined ||
      bucket === undefined ||
      this.publicBaseUrl === undefined
    ) {
      throw objectStorageUnavailable(
        'WRITING_CHART_STORAGE_UNAVAILABLE',
        'Writing chart storage is unavailable',
      );
    }
    try {
      const head = await client.send(
        new HeadObjectCommand({ Bucket: bucket, Key: ref.key }),
        { abortSignal: signal },
      );
      if (
        !isWritingChartContentType(head.ContentType) ||
        head.ContentLength === undefined ||
        head.ContentLength < 1 ||
        head.ContentLength > WRITING_CHART_MAX_BYTES ||
        head.ETag === undefined ||
        head.ETag === ''
      ) {
        return undefined;
      }
      const contentType: WritingChartContentType = head.ContentType;
      const size = head.ContentLength;
      const bytes = await this.readBoundedObject(
        client,
        bucket,
        ref.key,
        contentType,
        size,
        head.ETag,
        signal,
      );
      if (
        bytes === undefined ||
        !hasCompleteRasterImageContainer(contentType, bytes)
      ) {
        return undefined;
      }
      return { contentType, bytes };
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (objectStorageNotFound(error)) return undefined;
      throw objectStorageUnavailable(
        'WRITING_CHART_STORAGE_UNAVAILABLE',
        'Writing chart storage is unavailable',
        error,
        signal,
      );
    }
  }

  private async readBoundedObject(
    client: S3ClientPort,
    bucket: string,
    key: string,
    contentType: WritingChartContentType,
    size: number,
    etag: string,
    signal: AbortSignal,
  ): Promise<Uint8Array | undefined> {
    const response = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        Range: `bytes=0-${size - 1}`,
        IfMatch: etag,
      }),
      { abortSignal: signal },
    );
    if (
      response.ContentRange !== `bytes 0-${size - 1}/${size}` ||
      response.ContentLength !== size ||
      response.ETag !== etag ||
      !isAsyncIterable(response.Body)
    ) {
      destroyStream(response.Body);
      throw objectStorageUnavailable(
        'WRITING_CHART_STORAGE_UNAVAILABLE',
        'Writing chart storage is unavailable',
      );
    }
    if (
      response.ContentType !== undefined &&
      response.ContentType !== contentType
    ) {
      destroyStream(response.Body);
      return undefined;
    }
    return await this.readBoundedBody(response.Body, size, signal);
  }

  private abortError(signal: AbortSignal): AppError {
    return objectStorageUnavailable(
      'WRITING_CHART_STORAGE_UNAVAILABLE',
      'Writing chart storage is unavailable',
      signal.reason ?? 'aborted',
      signal,
    );
  }

  private async readBoundedBody(
    body: AsyncIterable<unknown>,
    expectedSize: number,
    signal: AbortSignal,
  ): Promise<Uint8Array | undefined> {
    const maxBytes = Math.min(expectedSize, WRITING_CHART_MAX_BYTES);
    const state = { aborted: false };
    const onAbort = (): void => {
      state.aborted = true;
      // Destroy without an error so closing the stream never raises an
      // unhandled 'error' event before the iterator observes abort.
      destroyStream(body);
    };
    if (signal.aborted) {
      onAbort();
      throw this.abortError(signal);
    }
    signal.addEventListener('abort', onAbort, { once: true });
    const chunks: Buffer[] = [];
    let received = 0;
    try {
      for await (const rawChunk of body) {
        if (state.aborted) {
          onAbort();
          throw this.abortError(signal);
        }
        const chunk = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : rawChunk instanceof Uint8Array
            ? Buffer.from(
                rawChunk.buffer,
                rawChunk.byteOffset,
                rawChunk.byteLength,
              )
            : undefined;
        if (chunk === undefined) {
          destroyStream(body);
          throw objectStorageUnavailable(
            'WRITING_CHART_STORAGE_UNAVAILABLE',
            'Writing chart storage is unavailable',
          );
        }
        received += chunk.byteLength;
        if (received > maxBytes) {
          destroyStream(body);
          return undefined;
        }
        chunks.push(chunk);
      }
    } catch (error) {
      destroyStream(body);
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    if (state.aborted) {
      throw this.abortError(signal);
    }
    if (received !== expectedSize) {
      throw objectStorageUnavailable(
        'WRITING_CHART_STORAGE_UNAVAILABLE',
        'Writing chart storage is unavailable',
      );
    }
    return Buffer.concat(chunks, received);
  }
}
