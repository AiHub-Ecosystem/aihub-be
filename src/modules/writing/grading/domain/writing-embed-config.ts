export type WritingEmbedEnvironment = 'production' | 'sandbox';

export interface WritingEmbedConfig {
  readonly embedId: string;
  readonly organizationId: string;
  readonly environment: WritingEmbedEnvironment;
  readonly origins: readonly string[];
}

export const WRITING_EMBED_ORIGIN_LIMIT = 20;

export function isWritingEmbedEnvironment(
  value: string,
): value is WritingEmbedEnvironment {
  return value === 'production' || value === 'sandbox';
}

/**
 * An embed origin is one exact serialized origin (ADR-0254 decision 28):
 * lowercase `https://host[:port]` with no path, query, fragment, or
 * wildcard. `http://localhost:<port>` is accepted in Sandbox only, so the
 * local Customer Web build can embed during development; Production never
 * accepts a cleartext origin.
 */
export function isValidWritingEmbedOrigin(
  origin: string,
  environment: WritingEmbedEnvironment,
): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') {
    return url.origin === origin && isSafeHost(url.hostname);
  }
  const localOrigin = /^http:\/\/localhost:([0-9]+)$/u.exec(origin);
  return (
    environment === 'sandbox' &&
    url.protocol === 'http:' &&
    url.hostname === 'localhost' &&
    url.origin === origin &&
    localOrigin !== null &&
    String(Number(localOrigin[1])) === localOrigin[1] &&
    Number(localOrigin[1]) <= 65_535
  );
}

function isSafeHost(hostname: string): boolean {
  if (/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/u.test(hostname)) {
    return hostname.split('.').every((part) => Number(part) <= 255);
  }
  return (
    hostname.length <= 253 &&
    hostname
      .split('.')
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  );
}
