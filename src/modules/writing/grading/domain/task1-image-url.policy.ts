import { TASK1_IMAGE_URL_MAX_LENGTH } from './writing-policy-vocabulary';

/**
 * `URL` canonicalises every IPv4 spelling (short, hex, octal, integer, trailing
 * dot) to a dotted quad and keeps IPv6 in brackets, so these two shapes are the
 * only IP literals that can arrive here.
 */
function isIpLiteral(hostname: string): boolean {
  return hostname.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(hostname);
}

// Names a resolver near the fetcher may answer with a loopback or private
// address (RFC 6761 localhost, RFC 6762 .local, RFC 8375 .home.arpa, ICANN's
// private-use .internal). A name without a dot is a search-domain lookup.
const NON_PUBLIC_NAME_SUFFIXES = [
  'localhost',
  'local',
  'internal',
  'home.arpa',
] as const;

function isNonPublicName(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  return (
    !name.includes('.') ||
    NON_PUBLIC_NAME_SUFFIXES.some(
      (suffix) => name === suffix || name.endsWith(`.${suffix}`),
    )
  );
}

/**
 * Checks only the submitted URL's structure. DNS destination checks stay with
 * AI Writing, which performs the image fetch.
 */
export function isAllowedTask1ImageUrl(
  value: string,
  maxLength = TASK1_IMAGE_URL_MAX_LENGTH,
): boolean {
  if (
    value.length === 0 ||
    value.length > maxLength ||
    value.trim() !== value ||
    /\s/.test(value)
  ) {
    return false;
  }

  const authority = value.match(/^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i)?.[1];
  if (authority === undefined || authority.includes('@')) {
    return false;
  }

  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.username !== '' ||
      url.password !== '' ||
      url.port !== ''
    ) {
      return false;
    }

    return !isIpLiteral(url.hostname) && !isNonPublicName(url.hostname);
  } catch {
    return false;
  }
}
