import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  EMAIL_ATTEMPT_TIMEOUT_MS,
  type EmailDispatchOptions,
  type EmailIdempotencyConflict,
  type EmailMessage,
  type EmailProviderResponse,
  EmailProviderTransportError,
  type EmailSenderPort,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import type { ResendRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';

const RESEND_ENDPOINT = 'https://api.resend.com/emails';

interface ResendResponse {
  readonly status: number;
  readonly headers: Pick<Headers, 'get'>;
  readonly body?: {
    cancel(): Promise<void>;
    getReader?(): ReadableStreamDefaultReader<Uint8Array>;
  } | null;
  text?(): Promise<string>;
}

/** Resend's error `name` values for a reused Idempotency-Key. */
const IDEMPOTENCY_CONFLICTS: Readonly<
  Record<string, EmailIdempotencyConflict>
> = {
  concurrent_idempotent_requests: 'concurrent',
  invalid_idempotent_request: 'payload_changed',
};

/** Provider response documents are bounded before parsing or retaining them. */
const MAX_RESPONSE_BODY_BYTES = 4_096;
const MAX_PROVIDER_MESSAGE_ID_BYTES = 255;

interface BoundedText {
  readonly text: string | undefined;
  readonly truncated: boolean;
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

/**
 * Undici holds the connection until a body is read or cancelled, so every
 * response is drained here instead of being left to garbage collection (#441).
 */
async function discardBody(response: ResendResponse): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The body is already closed or errored; nothing is held either way.
  }
}

/** Reads at most the provider response limit, cancelling the stream past it. */
async function readBoundedText(response: ResendResponse): Promise<BoundedText> {
  const reader = response.body?.getReader?.();
  if (reader === undefined) {
    if (response.text === undefined) {
      await discardBody(response);
      return { text: undefined, truncated: false };
    }
    const text = await response.text();
    return new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BODY_BYTES
      ? { text: undefined, truncated: true }
      : { text, truncated: false };
  }
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: text + decoder.decode(), truncated: false };
    bytes += value.byteLength;
    if (bytes > MAX_RESPONSE_BODY_BYTES) {
      await reader.cancel();
      return { text: undefined, truncated: true };
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function readIdempotencyConflict(
  response: ResendResponse,
): Promise<EmailIdempotencyConflict | undefined> {
  try {
    const { text } = await readBoundedText(response);
    if (text === undefined) return undefined;
    const parsed: unknown = JSON.parse(text);
    const name =
      typeof parsed === 'object' && parsed !== null && 'name' in parsed
        ? parsed.name
        : undefined;
    return typeof name === 'string' &&
      Object.hasOwn(IDEMPOTENCY_CONFLICTS, name)
      ? IDEMPOTENCY_CONFLICTS[name]
      : undefined;
  } catch {
    return undefined;
  }
}

async function readProviderMessageId(response: ResendResponse): Promise<{
  readonly providerMessageId?: string;
  readonly providerMessageIdParseError?: 'missing' | 'malformed';
}> {
  try {
    const bounded = await readBoundedText(response);
    if (bounded.text === undefined) {
      return {
        providerMessageIdParseError: bounded.truncated
          ? 'malformed'
          : 'missing',
      };
    }
    const parsed: unknown = JSON.parse(bounded.text);
    if (!isRecord(parsed) || !Object.hasOwn(parsed, 'id')) {
      return { providerMessageIdParseError: 'missing' };
    }
    const id = parsed['id'];
    if (
      typeof id !== 'string' ||
      id.trim().length === 0 ||
      id.includes('\0') ||
      hasUnpairedSurrogate(id) ||
      new TextEncoder().encode(id).byteLength > MAX_PROVIDER_MESSAGE_ID_BYTES
    ) {
      return { providerMessageIdParseError: 'malformed' };
    }
    return { providerMessageId: id };
  } catch {
    return { providerMessageIdParseError: 'malformed' };
  }
}

export type ResendFetch = (
  input: string,
  init?: RequestInit,
) => Promise<ResendResponse>;

export class ResendEmailSender implements EmailSenderPort {
  constructor(
    private readonly secrets: ResendRuntimeSecrets,
    private readonly from: string,
    private readonly fetcher: ResendFetch = fetch,
  ) {
    if (from.trim().length === 0) {
      throw internalError('RESEND_FROM is required');
    }
  }

  private headers(
    options: EmailDispatchOptions | undefined,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.secrets.apiKey}`,
      'content-type': 'application/json',
    };
    if (options?.idempotencyKey !== undefined) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }
    return headers;
  }

  async send(
    message: EmailMessage,
    options?: EmailDispatchOptions,
  ): Promise<EmailProviderResponse> {
    const request: RequestInit = {
      method: 'POST',
      headers: this.headers(options),
      body: JSON.stringify({
        from: this.from,
        to: [message.recipient],
        subject: message.subject,
        text: message.text,
        ...(message.html === undefined ? {} : { html: message.html }),
      }),
      signal: AbortSignal.timeout(EMAIL_ATTEMPT_TIMEOUT_MS),
      // A provider-supplied 3xx must not forward the message body, recipient,
      // or Idempotency-Key to another origin (#2361).
      redirect: 'error',
    };
    let response: ResendResponse;
    try {
      response = await this.fetcher(RESEND_ENDPOINT, request);
    } catch {
      throw new EmailProviderTransportError();
    }

    const retryAfter = response.headers.get('retry-after') ?? undefined;
    if (response.status !== 409) {
      if (response.status >= 200 && response.status < 300) {
        const providerMessage = await readProviderMessageId(response);
        return { status: response.status, retryAfter, ...providerMessage };
      }
      await discardBody(response);
      return { status: response.status, retryAfter };
    }
    const idempotencyConflict = await readIdempotencyConflict(response);
    return {
      status: response.status,
      retryAfter,
      ...(idempotencyConflict === undefined ? {} : { idempotencyConflict }),
    };
  }
}
