import { createHash, randomBytes } from 'node:crypto';
import { internalError } from '@/common/errors/app-error';
import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import {
  type GeneratedApiKey,
  apiKeyDisplayPrefix,
  apiKeyPrefixForEnvironment,
} from '@/modules/identity/api-keys/domain/api-key';

const nextOrganizationApiKeyId = prefixedIdGenerator('ak_');

const API_KEY_SECRET_LENGTH = 43;
const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export function hashApiKey(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * The one encoder of an API key: 32 random bytes as a zero-padded base62
 * secret, the environment prefix, the hash and the display prefix. Both key
 * families call it, so a change to entropy or format reaches both.
 */
function mintApiKey(
  id: string,
  environment?: AihubEnvironment,
): GeneratedApiKey {
  let value = BigInt(`0x${randomBytes(32).toString('hex')}`);
  let secret = '';
  while (value > 0n) {
    const character = BASE62[Number(value % 62n)];
    if (character === undefined) {
      throw internalError('API key alphabet is misconfigured');
    }
    secret = character + secret;
    value /= 62n;
  }

  const raw = `${apiKeyPrefixForEnvironment(environment)}${secret.padStart(
    API_KEY_SECRET_LENGTH,
    '0',
  )}`;
  return {
    id,
    raw,
    hash: hashApiKey(raw),
    prefix: apiKeyDisplayPrefix(raw),
  };
}

export function generateApiKey(
  id: string,
  environment?: AihubEnvironment,
): GeneratedApiKey {
  return mintApiKey(id, environment);
}

/** Same-millisecond `ak_` order follows mint order within this process only. */
export function generateOrganizationApiKey(
  now: Date = new Date(),
  environment?: AihubEnvironment,
): GeneratedApiKey {
  return mintApiKey(nextOrganizationApiKeyId(now), environment);
}
