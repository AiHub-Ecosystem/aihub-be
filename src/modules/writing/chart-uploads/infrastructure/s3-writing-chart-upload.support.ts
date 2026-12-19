import { isSafeObjectKey } from '@/modules/uploads/public';

export function validBaseUrl(value: string | undefined): URL | undefined {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '') return undefined;
  try {
    const url = new URL(trimmed);
    if (
      url.protocol !== 'https:' ||
      url.username !== '' ||
      url.password !== '' ||
      url.port !== '' ||
      url.hostname.toLowerCase() !== 's3.wispace.app' ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== ''
    )
      return undefined;
    return new URL(url.href.endsWith('/') ? url.href : `${url.href}/`);
  } catch {
    return undefined;
  }
}

// The anchored regex is the allowlist; the shared denylist stays explicit so
// all three storages refuse the same keys if this regex is ever loosened.
// A published key is either the public one or one attempt's generation key
// under it (#1206).
export function isChartKey(
  value: string,
  stage: 'staging' | 'published',
): boolean {
  const pattern =
    stage === 'staging'
      ? /^writing-charts\/chart_[0-9A-HJKMNP-TV-Z]{26}\/staging$/
      : /^writing-charts\/chart_[0-9A-HJKMNP-TV-Z]{26}\/published(?:\/[A-Za-z0-9_-]{1,64})?$/;
  return pattern.test(value) && isSafeObjectKey(value);
}
