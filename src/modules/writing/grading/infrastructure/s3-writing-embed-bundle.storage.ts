import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';

import { Singleflight } from '@/common/cache/singleflight';
import { AppError, internalError } from '@/common/errors/app-error';
import type {
  WritingEmbedBundleObject,
  WritingEmbedBundleStoragePort,
} from '@/modules/writing/grading/application/writing-embed-bundle.port';

export const DEFAULT_WRITING_EMBED_BUNDLE_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_WRITING_EMBED_BUNDLE_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const DEFAULT_WRITING_EMBED_BUNDLE_MAX_ENTRIES = 64;
export const DEFAULT_WRITING_EMBED_BUNDLE_READ_TIMEOUT_MS = 10_000;

export interface WritingEmbedBundleCacheOptions {
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxEntries?: number;
  readonly readTimeoutMs?: number;
}

interface CachedBundleEntry {
  readonly bytes: Buffer;
  readonly contentType?: string;
}

type BundleFlightResult =
  | { readonly kind: 'missing' }
  | {
      readonly kind: 'bytes';
      readonly bytes: Buffer;
      readonly contentType?: string;
    };

function isMissingObject(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) {
    return false;
  }
  return error.name === 'NoSuchKey' || error.name === 'NoSuchBucket';
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof (value as AsyncIterable<unknown> | undefined)?.[
      Symbol.asyncIterator
    ] === 'function'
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

function abortReason(signal: AbortSignal): unknown {
  return (
    signal.reason ??
    new AppError({
      code: 'INTERNAL_ERROR',
      message: 'Writing embed bundle read was aborted',
      retryable: true,
    })
  );
}

async function waitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(abortReason(signal));
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
        return value;
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
        return undefined;
      },
    );
  });
}

async function readBytes(
  body: AsyncIterable<unknown>,
  signal: AbortSignal,
): Promise<Buffer> {
  const state: { aborted: boolean } = { aborted: false };
  const onAbort = (): void => {
    state.aborted = true;
    // Destroy without an error so closing the stream never raises an
    // unhandled 'error' event before the iterator observes abort.
    destroyStream(body);
  };
  if (signal.aborted) {
    onAbort();
    throw abortReason(signal);
  }
  signal.addEventListener('abort', onAbort, { once: true });
  const chunks: Buffer[] = [];
  let received = 0;
  try {
    for await (const rawChunk of body) {
      if (state.aborted) {
        throw abortReason(signal);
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
        throw internalError('Writing embed bundle body chunk is invalid');
      }
      received += chunk.byteLength;
      chunks.push(chunk);
    }
  } catch (error) {
    destroyStream(body);
    if (state.aborted) throw abortReason(signal);
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  if (state.aborted) {
    throw abortReason(signal);
  }
  return Buffer.concat(chunks, received);
}

/**
 * Reads pinned embed bundles from SeaweedFS (#2412, ADR-0254 decision 26,
 * #2653, ADR-0283): keys live under `embed/writing-micro/<version>/`, the
 * version is fixed per process, and published files are immutable. Complete
 * files (including `index.html`) stay in a bounded LRU memory cache so opening
 * the iframe does not hit object storage after the first read.
 */
export class S3WritingEmbedBundleStorage
  implements WritingEmbedBundleStoragePort
{
  private readonly cache = new Map<string, CachedBundleEntry>();
  private readonly flights = new Singleflight<string, BundleFlightResult>();
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxEntries: number;
  private readonly readTimeoutMs: number;
  private totalBytes = 0;

  constructor(
    private readonly client: S3Client | undefined,
    private readonly bucket: string | undefined,
    private readonly version: string | undefined,
    options: WritingEmbedBundleCacheOptions = {},
  ) {
    this.maxFileBytes =
      options.maxFileBytes ?? DEFAULT_WRITING_EMBED_BUNDLE_MAX_FILE_BYTES;
    this.maxTotalBytes =
      options.maxTotalBytes ?? DEFAULT_WRITING_EMBED_BUNDLE_MAX_TOTAL_BYTES;
    this.maxEntries =
      options.maxEntries ?? DEFAULT_WRITING_EMBED_BUNDLE_MAX_ENTRIES;
    this.readTimeoutMs =
      options.readTimeoutMs ?? DEFAULT_WRITING_EMBED_BUNDLE_READ_TIMEOUT_MS;
  }

  async open(
    key: string,
    signal: AbortSignal,
  ): Promise<WritingEmbedBundleObject | undefined> {
    if (
      this.client === undefined ||
      this.bucket === undefined ||
      this.bucket.length === 0 ||
      this.version === undefined ||
      this.version.length === 0
    ) {
      return undefined;
    }
    const objectKey = `embed/writing-micro/${this.version}/${key}`;
    const cached = this.getCached(objectKey);
    if (cached !== undefined) {
      return {
        body: cached.bytes,
        ...(cached.contentType === undefined
          ? {}
          : { contentType: cached.contentType }),
      };
    }
    if (signal.aborted) {
      throw abortReason(signal);
    }
    const client = this.client;
    const bucket = this.bucket;
    // Do not bind the shared flight to the first caller's signal: one
    // disconnecting browser must not cancel or poison concurrent readers.
    const flight = this.flights.run(objectKey, async () =>
      this.fetchAndCache(client, bucket, objectKey),
    );
    const result = await waitWithSignal(flight, signal);
    if (result.kind === 'missing') return undefined;
    return {
      body: result.bytes,
      ...(result.contentType === undefined
        ? {}
        : { contentType: result.contentType }),
    };
  }

  private getCached(objectKey: string): CachedBundleEntry | undefined {
    const entry = this.cache.get(objectKey);
    if (entry === undefined) return undefined;
    this.cache.delete(objectKey);
    this.cache.set(objectKey, entry);
    return entry;
  }

  private setCached(objectKey: string, entry: CachedBundleEntry): void {
    const size = entry.bytes.byteLength;
    if (
      this.maxEntries <= 0 ||
      size > this.maxFileBytes ||
      size > this.maxTotalBytes
    ) {
      return;
    }
    const previous = this.cache.get(objectKey);
    if (previous !== undefined) {
      this.totalBytes -= previous.bytes.byteLength;
      this.cache.delete(objectKey);
    }
    while (
      this.cache.size >= this.maxEntries ||
      this.totalBytes + size > this.maxTotalBytes
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (oldest !== undefined) {
        this.totalBytes -= oldest.bytes.byteLength;
      }
    }
    this.cache.set(objectKey, entry);
    this.totalBytes += size;
  }

  private async fetchAndCache(
    client: S3Client,
    bucket: string,
    objectKey: string,
  ): Promise<BundleFlightResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.readTimeoutMs);
    timer.unref();
    try {
      const response = await waitWithSignal(
        client.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey }), {
          abortSignal: controller.signal,
        }),
        controller.signal,
      );
      if (controller.signal.aborted) throw abortReason(controller.signal);
      if (response.Body === undefined) return { kind: 'missing' };
      const length = response.ContentLength;
      if (length !== undefined && length < 0) {
        destroyStream(response.Body);
        throw internalError('Writing embed bundle content length is invalid');
      }
      if (!isAsyncIterable(response.Body)) {
        destroyStream(response.Body);
        throw internalError('Writing embed bundle body is not readable');
      }
      const bytes = await readBytes(response.Body, controller.signal);
      if (
        response.ContentLength !== undefined &&
        bytes.byteLength !== response.ContentLength
      ) {
        throw internalError('Writing embed bundle read was truncated');
      }
      const entry: CachedBundleEntry = {
        bytes,
        ...(response.ContentType === undefined
          ? {}
          : { contentType: response.ContentType }),
      };
      this.setCached(objectKey, entry);
      return { kind: 'bytes', ...entry };
    } catch (error) {
      if (controller.signal.aborted) {
        throw new AppError({
          code: 'INTERNAL_ERROR',
          message: 'Writing embed bundle read timed out',
          retryable: true,
        });
      }
      if (isMissingObject(error)) return { kind: 'missing' };
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
