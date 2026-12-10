export const IDENTITY_CONFIG_ALGORITHMS = ['RS256', 'ES256'] as const;

/**
 * The largest customer JWKS a supported key-rotation overlap needs. The byte
 * ceiling is separate; exceeding either one rejects the whole document.
 */
export const JWKS_MAX_PUBLIC_KEYS = 16;

export type IdentityConfigAlgorithm =
  (typeof IDENTITY_CONFIG_ALGORITHMS)[number];

export type IdentityConfigStatus = 'active' | 'disabled';

export interface PublicJsonWebKey {
  readonly [member: string]: unknown;
}

export interface PublicJsonWebKeySet {
  readonly keys: readonly PublicJsonWebKey[];
}

const PRIVATE_JWK_MEMBERS = new Set([
  'd',
  'p',
  'q',
  'dp',
  'dq',
  'qi',
  'oth',
  'k',
]);

// arch-check: domain code may not import src/common, so it keeps its own guard.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function base64UrlString(value: unknown): value is string {
  return nonEmptyString(value) && /^[A-Za-z0-9_-]+$/.test(value);
}

function hasPublicKeyMaterial(key: Record<string, unknown>): boolean {
  if (key['kty'] === 'RSA') {
    return base64UrlString(key['n']) && base64UrlString(key['e']);
  }

  if (key['kty'] === 'EC') {
    return (
      key['crv'] === 'P-256' &&
      base64UrlString(key['x']) &&
      base64UrlString(key['y'])
    );
  }

  return false;
}

function hasUsableKeyMetadata(key: Record<string, unknown>): boolean {
  if (
    key['kid'] !== undefined &&
    (typeof key['kid'] !== 'string' || key['kid'].length === 0)
  ) {
    return false;
  }

  if (key['use'] !== undefined && key['use'] !== 'sig') {
    return false;
  }

  if (key['key_ops'] !== undefined) {
    return (
      Array.isArray(key['key_ops']) &&
      key['key_ops'].every((operation) => typeof operation === 'string') &&
      key['key_ops'].includes('verify')
    );
  }

  return true;
}

export function isPublicJsonWebKey(value: unknown): value is PublicJsonWebKey {
  if (
    !isRecord(value) ||
    !hasPublicKeyMaterial(value) ||
    !hasUsableKeyMetadata(value) ||
    Object.keys(value).some((member) => PRIVATE_JWK_MEMBERS.has(member))
  ) {
    return false;
  }

  if (
    value['alg'] !== undefined &&
    value['alg'] !== 'RS256' &&
    value['alg'] !== 'ES256'
  ) {
    return false;
  }

  return !(
    (value['alg'] === 'RS256' && value['kty'] !== 'RSA') ||
    (value['alg'] === 'ES256' && value['kty'] !== 'EC')
  );
}

export function parsePublicJsonWebKeySet(
  value: unknown,
): PublicJsonWebKeySet | undefined {
  if (
    !isRecord(value) ||
    !Array.isArray(value['keys']) ||
    value['keys'].length === 0 ||
    value['keys'].length > JWKS_MAX_PUBLIC_KEYS
  ) {
    return undefined;
  }

  const keys: PublicJsonWebKey[] = [];
  for (const candidate of value['keys']) {
    if (!isPublicJsonWebKey(candidate)) {
      return undefined;
    }
    keys.push({ ...candidate });
  }

  return { keys };
}

/**
 * The one rule for a customer JWKS URL: HTTPS on port 443 with no embedded
 * credentials. Saving a configuration, reading one back, and fetching the keys
 * all ask this function, so they cannot disagree on what a safe URL is. Whether
 * the host resolves to a public address is a network question the fetcher
 * answers. A non-default port is refused before that question is asked.
 */
export function isSafeJwksUrl(value: string | URL): boolean {
  let url: URL;
  try {
    url = typeof value === 'string' ? new URL(value) : value;
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    (url.port.length === 0 || url.port === '443')
  );
}
