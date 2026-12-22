/**
 * The one fetch boundary for a provider's OpenAPI document (#2258): the
 * provider is untrusted, so the decoded body is capped while it streams in,
 * redirects are refused, and nothing beyond the declared JSON encoding is
 * accepted. Diagnostics carry a class, never the body.
 */

/** The committed snapshot is ~94 KB; 5 MiB leaves room for real growth. */
export const PROVIDER_CONTRACT_MAX_BYTES = 5 * 1024 * 1024;
export const PROVIDER_CONTRACT_TIMEOUT_MS = 30_000;

export class ProviderContractError extends Error {
  /**
   * @param {'fetch' | 'status' | 'content-type' | 'content-encoding' | 'too-large' | 'invalid-json' | 'timeout'} kind
   * @param {string} [detail]
   */
  constructor(kind, detail) {
    super(
      `provider contract refresh failed: ${kind}${detail === undefined ? '' : ` (${detail})`}`,
    );
    this.name = 'ProviderContractError';
    this.kind = kind;
  }
}

/** @param {unknown} error */
function failureKind(error) {
  const name = error instanceof Error ? error.name : '';
  return name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'fetch';
}

/**
 * Reads at most `maxBytes` decoded bytes, then refuses. `fetch` already
 * decompresses gzip/br/deflate, so the cap applies after expansion and an
 * encoding cannot bypass it.
 *
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array>}
 */
export async function readBoundedBody(response, maxBytes) {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ProviderContractError('too-large', `${declared} bytes declared`);
  }
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new ProviderContractError('too-large', `over ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof ProviderContractError) throw error;
    throw new ProviderContractError(failureKind(error));
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * @param {string} url
 * @param {{
 *   readonly fetch?: typeof globalThis.fetch,
 *   readonly maxBytes?: number,
 *   readonly timeoutMs?: number,
 * }} options
 * @returns {Promise<unknown>}
 */
export async function fetchProviderContract(
  url,
  {
    fetch: fetchImpl = globalThis.fetch,
    maxBytes = PROVIDER_CONTRACT_MAX_BYTES,
    timeoutMs = PROVIDER_CONTRACT_TIMEOUT_MS,
  } = {},
) {
  let response;
  try {
    response = await fetchImpl(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new ProviderContractError(failureKind(error));
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ProviderContractError('status', String(response.status));
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!/^application\/(?:[\w.+-]+\+)?json(?:;|$)/i.test(contentType.trim())) {
    await response.body?.cancel().catch(() => undefined);
    throw new ProviderContractError('content-type');
  }
  const encoding = response.headers.get('content-encoding');
  if (
    encoding !== null &&
    !['identity', 'gzip', 'x-gzip', 'deflate', 'br'].includes(
      encoding.trim().toLowerCase(),
    )
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new ProviderContractError('content-encoding');
  }
  const body = await readBoundedBody(response, maxBytes);
  try {
    return /** @type {unknown} */ (
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
    );
  } catch {
    throw new ProviderContractError('invalid-json');
  }
}
