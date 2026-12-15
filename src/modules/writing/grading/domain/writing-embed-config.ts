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
  if (url.origin !== origin) return false;
  if (url.protocol === 'https:') return true;
  return (
    environment === 'sandbox' &&
    url.protocol === 'http:' &&
    url.hostname === 'localhost'
  );
}
