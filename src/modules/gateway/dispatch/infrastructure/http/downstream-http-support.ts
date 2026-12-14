import { File } from 'node:buffer';

import { context } from '@opentelemetry/api';
import { type Dispatcher, FormData as UndiciFormData } from 'undici/index.js';

import { isRecord } from '@/common/is-record';
import { createTraceContextHeaders } from '@/common/observability/tracing/inbound-trace-context-propagator';
import { contractViolation } from '@/downstream/contract-violation';
import type {
  DownstreamMultipartBody,
  DownstreamRequest,
} from '@/downstream/downstream.types';

function withoutTraceContextHeaders(
  source: object | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(source ?? {})) {
    if (
      typeof value === 'string' &&
      !['traceparent', 'tracestate', 'baggage'].includes(key.toLowerCase())
    ) {
      headers[key] = value;
    }
  }
  return headers;
}

export function aiServiceRequestHeaders(
  requestHeaders: DownstreamRequest['headers'] | undefined,
  authorization: string | undefined,
  contentType: string | undefined,
  requestId: string,
  deadlineMs: number,
  configuredHeaders: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...createTraceContextHeaders(context.active()),
    ...withoutTraceContextHeaders(requestHeaders),
    ...(authorization === undefined ? {} : { authorization }),
    ...(contentType === undefined ? {} : { 'content-type': contentType }),
    'x-request-id': requestId,
    'x-request-deadline': String(deadlineMs),
    // Configured credentials are applied last so an adapter cannot replace
    // the per-service credential header AIHUB owns (#1866).
    ...withoutTraceContextHeaders(configuredHeaders),
  };
  return headers;
}

export function normalizeHeaders(
  headers: ResponseHeaders,
): Readonly<Record<string, string>> {
  const normalized: Record<string, string> = {};

  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }

    normalized[name.toLowerCase()] = Array.isArray(value)
      ? value.join(', ')
      : value;
  }

  return normalized;
}

const INITIAL_RESPONSE_CAPACITY_BYTES = 8 * 1024;

/**
 * Reads a response body as JSON, counting the bytes as they arrive. Past the
 * limit the body is destroyed, which cancels the stream and frees its
 * connection, before an oversized value is allocated. The limit applies to the
 * bytes on the wire: the client does not ask for or decode a content encoding,
 * so those are also the bytes that become the JSON text (#377).
 *
 * Bytes are copied into one buffer that grows by doubling, capped at
 * `maxBytes`, and each received chunk is dropped as soon as it is copied.
 * Allocation therefore depends on the bounded body size, never on how many
 * chunks carried it: a one-byte-chunked body retains at most one
 * `maxBytes` buffer steady-state (256 KiB for Writing, 1 MiB for Speaking),
 * and under `2 * maxBytes` transiently while a grow copies the old buffer
 * into a new one (#2242).
 */
export async function readJsonWithin(
  body: AsyncIterable<unknown> & { destroy(): unknown },
  maxBytes: number,
): Promise<unknown> {
  let buffer = Buffer.allocUnsafe(
    Math.min(maxBytes, INITIAL_RESPONSE_CAPACITY_BYTES),
  );
  let received = 0;
  for await (const chunk of body) {
    const bytes =
      chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk));
    received += bytes.byteLength;
    if (received > maxBytes) {
      body.destroy();
      throw contractViolation(
        `response body exceeds the ${maxBytes} byte limit`,
      );
    }
    if (received > buffer.length) {
      const grown = Buffer.allocUnsafe(
        Math.min(maxBytes, Math.max(buffer.length * 2, received)),
      );
      buffer.copy(grown);
      buffer = grown;
    }
    buffer.set(bytes, received - bytes.byteLength);
  }
  return JSON.parse(new TextDecoder().decode(buffer.subarray(0, received)));
}

export function isMultipartBody(
  value: unknown,
): value is DownstreamMultipartBody {
  return isRecord(value) && 'kind' in value && value['kind'] === 'multipart';
}

export function toRequestBody(
  value: unknown,
): Dispatcher.RequestOptions['body'] | undefined {
  if (isMultipartBody(value)) {
    const form = new UndiciFormData();
    form.set(
      value.file.fieldName,
      // A File built from a Blob references its data; it does not copy it.
      new File([value.file.blob], value.file.filename, {
        type: value.file.contentType,
      }),
      value.file.filename,
    );
    for (const [name, fieldValue] of Object.entries(value.fields)) {
      form.set(name, fieldValue);
    }
    return form;
  }

  return JSON.stringify(value);
}

type ResponseHeaders = Record<string, string | string[] | undefined>;
