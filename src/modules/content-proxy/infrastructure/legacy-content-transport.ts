import type { TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { fetch as undiciFetch } from 'undici/index.js';

import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';

const DEFAULT_TIMEOUT_MS = 10_000;
export const PRACTICE_CONTENT_FAILURE_MESSAGE =
  'Practice content request could not be completed';

/**
 * One shared ceiling for every legacy content family. The largest captured
 * upstream body is the unpaginated Writing list at 165 KB, so 2 MiB leaves
 * roughly 12x headroom for all catalog and detail contracts (#2302).
 */
export const MAX_LEGACY_CONTENT_RESPONSE_BYTES = 2 * 1024 * 1024;

export class CallerDisconnectedError extends Error {
  constructor() {
    super('Content caller disconnected');
    this.name = 'CallerDisconnectedError';
  }
}

interface SharedBody {
  readonly controller: AbortController;
  readonly promise: Promise<string>;
  consumers: number;
}

function responseTooLarge(): AppError {
  return new AppError({
    code: 'AI_SERVICE_CONTRACT_VIOLATION',
    message: PRACTICE_CONTENT_FAILURE_MESSAGE,
    retryable: false,
    diagnostic: `content_proxy:legacy_backend:response_exceeded_limit:${MAX_LEGACY_CONTENT_RESPONSE_BYTES}`,
  });
}

async function cancelQuietly(
  target: { cancel(): Promise<unknown> } | null | undefined,
): Promise<void> {
  await target?.cancel().catch(() => undefined);
}

/**
 * Reads a response body while counting bytes as they arrive. A declared
 * `Content-Length` over the limit is refused before reading, and the stream
 * counter enforces the same limit for chunked or understated responses.
 * Cancelling the reader releases the connection (#2302).
 */
async function readBodyWithin(
  body: ReadableStream<Uint8Array> | null,
  contentLength: string | null,
  signal: AbortSignal,
): Promise<string> {
  // Content-Length is the wire size; the counter below bounds the decoded bytes.
  const declared = contentLength === null ? Number.NaN : Number(contentLength);
  if (
    Number.isSafeInteger(declared) &&
    declared > MAX_LEGACY_CONTENT_RESPONSE_BYTES
  ) {
    await cancelQuietly(body);
    throw responseTooLarge();
  }
  if (body === null) {
    return '';
  }

  const reader = body.getReader();
  const cancelOnAbort = () => {
    void cancelQuietly(reader);
  };
  signal.addEventListener('abort', cancelOnAbort, { once: true });
  if (signal.aborted) cancelOnAbort();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      received += next.value.byteLength;
      if (received > MAX_LEGACY_CONTENT_RESPONSE_BYTES) {
        await cancelQuietly(reader);
        throw responseTooLarge();
      }
      chunks.push(next.value);
    }
    if (signal.aborted) throw new CallerDisconnectedError();
  } finally {
    signal.removeEventListener('abort', cancelOnAbort);
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class LegacyContentTransport {
  readonly baseUrl: string;
  private readonly fetchFn: typeof undiciFetch;
  private readonly internalKeyHeader: Readonly<Record<string, string>>;
  private readonly inFlightBodies = new Map<string, SharedBody>();

  constructor(
    baseUrl: string,
    fetchFn: typeof undiciFetch = undiciFetch,
    internalKey?: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/u, '');
    this.fetchFn = fetchFn;
    this.internalKeyHeader =
      internalKey === undefined ? {} : { 'X-Internal-Key': internalKey };
  }

  assertValid(schema: TSchema, value: unknown, resource: string): void {
    if (!Value.Check(schema, value)) {
      throw new AppError({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        message: PRACTICE_CONTENT_FAILURE_MESSAGE,
        retryable: false,
        diagnostic:
          `content_proxy:legacy_backend:constructed_resource_invalid:${resource}`.slice(
            0,
            400,
          ),
      });
    }
  }

  async fetchJson<T>(
    url: string,
    resource: string,
    headers: Readonly<Record<string, string>> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    const body = await this.fetchBody(url, headers, signal);
    try {
      return JSON.parse(body) as T;
    } catch (error) {
      throw new AppError({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        message: PRACTICE_CONTENT_FAILURE_MESSAGE,
        retryable: false,
        diagnostic:
          `content_proxy:legacy_backend:invalid_json:${resource}`.slice(0, 400),
        cause: error,
      });
    }
  }

  /**
   * #2144: concurrent identical GETs share one upstream call. undici's
   * `interceptors.deduplicate()` was evaluated and rejected for this seam:
   * it buffers the whole response per waiting handler and only applies to
   * requests the configured dispatcher actually carries, while every caller
   * here goes through the injected `fetchFn`. Sharing the in-flight promise
   * at this seam gives the same one-call guarantee for any fetcher, and each
   * caller still parses the shared text itself. The entry is dropped as
   * soon as the request settles, so this never serves a stale response.
   */
  private async fetchBody(
    url: string,
    headers: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted === true) throw new CallerDisconnectedError();
    const key = inFlightKey(url, headers);
    let shared = this.inFlightBodies.get(key);
    if (shared === undefined) {
      const controller = new AbortController();
      const entry: SharedBody = {
        controller,
        consumers: 0,
        promise: this.fetchBodyUncached(
          url,
          headers,
          controller.signal,
        ).finally(() => {
          if (this.inFlightBodies.get(key) === entry)
            this.inFlightBodies.delete(key);
        }),
      };
      shared = entry;
      this.inFlightBodies.set(key, entry);
    }
    const entry = shared;
    entry.consumers += 1;
    return new Promise<string>((resolve, reject) => {
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        signal?.removeEventListener('abort', onAbort);
        entry.consumers -= 1;
        if (entry.consumers === 0 && signal?.aborted === true) {
          if (this.inFlightBodies.get(key) === entry)
            this.inFlightBodies.delete(key);
          entry.controller.abort();
        }
      };
      const onAbort = () => {
        release();
        reject(new CallerDisconnectedError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (body) => {
          release();
          resolve(body);
          return undefined;
        },
        (error: unknown) => {
          release();
          reject(
            signal?.aborted === true ? new CallerDisconnectedError() : error,
          );
          return undefined;
        },
      );
      if (signal?.aborted === true) onAbort();
    });
  }

  private async fetchBodyUncached(
    url: string,
    headers: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<string> {
    try {
      const response = await this.fetchFn(url, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          ...headers,
          ...this.internalKeyHeader,
        },
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        ]),
      });

      if (!response.ok) {
        await cancelQuietly(response.body);
        throw new AppError({
          code:
            response.status >= 500
              ? 'AI_SERVICE_UNAVAILABLE'
              : 'AI_SERVICE_ERROR',
          message: PRACTICE_CONTENT_FAILURE_MESSAGE,
          retryable: response.status >= 500,
          downstreamStatus: response.status,
          diagnostic: `content_proxy:legacy_backend:upstream_status:${response.status}`,
        });
      }

      return await readBodyWithin(
        response.body,
        response.headers.get('content-length'),
        signal,
      );
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }

      if (signal.aborted) throw new CallerDisconnectedError();
      const isTimeout =
        isRecord(error) &&
        (error['name'] === 'TimeoutError' || error['name'] === 'AbortError');

      throw new AppError({
        code: isTimeout ? 'AI_SERVICE_TIMEOUT' : 'AI_SERVICE_UNAVAILABLE',
        message: PRACTICE_CONTENT_FAILURE_MESSAGE,
        retryable: true,
        diagnostic: isTimeout
          ? 'content_proxy:legacy_backend:upstream_timeout'
          : 'content_proxy:legacy_backend:upstream_connection_failed',
        cause: error,
      });
    }
  }
}

export function isValidTotalPages(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function inFlightKey(
  url: string,
  headers: Readonly<Record<string, string>>,
): string {
  const stable = Object.entries(headers)
    .filter(([name]) => name.toLowerCase() !== 'x-request-id')
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => `${name.toLowerCase()}:${value}`);
  return `${url}\n${stable.join('\n')}`;
}
