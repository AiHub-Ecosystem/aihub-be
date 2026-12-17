/**
 * Verifier-cost probe for the JWKS key-count bound (#2421, ADR-0255 section 8).
 *
 * It runs the real UserAssertionVerifier and the real jose crypto over key sets
 * of increasing cardinality and reports, per cardinality, the verification
 * latency percentiles and the process CPU per verification. The selection-only
 * column isolates the linear scan from key import and signature verification.
 *
 * Run: bun run measure:jwks-key-set
 * Env: PROBE_SAMPLES (per measurement, default 200),
 *      PROBE_CARDINALITIES (comma list, default 1,2,4,8,16).
 *
 * It is hermetic: no network, no database, keys are generated in-process, and
 * nothing outside this process's own numbers is measured. A run on a shared or
 * virtualized machine is relative evidence about the growth curve, not host
 * capacity; record the runner with the result.
 */
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { performance } from 'node:perf_hooks';

import { SignJWT, generateKeyPair } from 'jose';

import type { OrganizationIdentityConfig } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import type { PublicJsonWebKey } from '@/modules/identity/shared/domain/organization-identity-config';
import type { JwksKeyProviderPort } from '@/modules/identity/user-assertions/application/jwks-key-provider.port';
import type { UserAssertionCryptoPort } from '@/modules/identity/user-assertions/application/user-assertion-crypto.port';
import { UserAssertionVerifier } from '@/modules/identity/user-assertions/application/user-assertion-verifier';
import { JoseUserAssertionCrypto } from '@/modules/identity/user-assertions/infrastructure/jose-user-assertion-crypto';

import { summarizeLatency } from '../../user-access-token-revocation-benchmark/summary';

const SAMPLES = Number(process.env['PROBE_SAMPLES'] ?? '200');
const CARDINALITIES = (process.env['PROBE_CARDINALITIES'] ?? '1,2,4,8,16')
  .split(',')
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isInteger(value) && value > 0);
const NOW_SECONDS = 1_700_000_000;
const ISSUER = 'https://probe.aihub.invalid';

const CONFIG: OrganizationIdentityConfig = {
  organizationId: 'org_probe',
  issuer: ISSUER,
  jwksUrl: null,
  publicKeysJwks: null,
  allowedAlgorithms: ['RS256', 'ES256'],
  maxAssertionTtlSeconds: 300,
  status: 'active',
};

interface SigningFixture {
  readonly privateKey: Parameters<SignJWT['sign']>[0];
  readonly publicJwk: PublicJsonWebKey;
}

async function signingFixture(
  algorithm: 'RS256' | 'ES256',
): Promise<SigningFixture> {
  const { privateKey, publicKey } = await generateKeyPair(algorithm, {
    extractable: true,
  });
  const jwk = await crypto.subtle.exportKey('jwk', publicKey);
  return {
    privateKey,
    publicJwk: { ...(jwk as Record<string, unknown>), alg: algorithm },
  };
}

async function assertion(
  fixture: SigningFixture,
  algorithm: 'RS256' | 'ES256',
  kid: string | undefined,
): Promise<string> {
  const builder = new SignJWT({})
    .setProtectedHeader({
      alg: algorithm,
      ...(kid === undefined ? {} : { kid }),
    })
    .setIssuer(ISSUER)
    .setAudience('aihub')
    .setSubject('user_123')
    .setIssuedAt(NOW_SECONDS - 10)
    .setExpirationTime(NOW_SECONDS + 100)
    .setJti('jti-probe');
  return builder.sign(fixture.privateKey);
}

function provider(keys: readonly PublicJsonWebKey[]): JwksKeyProviderPort {
  const jwks = { keys };
  return {
    resolve: async () => jwks,
    validateRemote: async () => jwks,
  };
}

/**
 * A crypto stand-in that keeps only the verifier's own work (header decode,
 * key-set bound, candidate scan): it returns a valid claim set without
 * importing a key or checking a signature.
 */
const selectionOnlyCrypto: UserAssertionCryptoPort = {
  decodeHeader: () => ({ alg: 'RS256', kid: 'key-0' }),
  verify: async () => ({
    iss: ISSUER,
    aud: 'aihub',
    sub: 'user_123',
    jti: 'jti-probe',
    iat: NOW_SECONDS - 10,
    exp: NOW_SECONDS + 100,
  }),
};

async function measure(
  label: string,
  crypto: UserAssertionCryptoPort,
  keys: readonly PublicJsonWebKey[],
  signed: string,
): Promise<{
  readonly label: string;
  readonly keys: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly p99Ms: number | null;
  readonly cpuUsPerVerify: number;
}> {
  const subject = new UserAssertionVerifier(provider(keys), crypto, {
    currentTimeSeconds: async () => NOW_SECONDS,
    reserve: async () => true,
  });
  const run = async () =>
    await subject.verify({
      signedAssertion: signed,
      organizationId: 'org_probe',
      config: CONFIG,
    });

  for (let index = 0; index < 20; index += 1) await run();

  const latencies: number[] = [];
  const cpuBefore = process.cpuUsage();
  for (let index = 0; index < SAMPLES; index += 1) {
    const started = performance.now();
    await run();
    latencies.push(performance.now() - started);
  }
  const cpu = process.cpuUsage(cpuBefore);
  const summary = summarizeLatency(latencies);
  return {
    label,
    keys: keys.length,
    p50Ms: summary.p50Ms,
    p95Ms: summary.p95Ms,
    p99Ms: summary.p99Ms,
    cpuUsPerVerify: Math.round((cpu.user + cpu.system) / SAMPLES),
  };
}

function provenance(): Record<string, string> {
  const cpus = os.cpus();
  let commit = 'unknown';
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
  } catch {
    // A checkout without git still measures; the commit is simply unknown.
  }
  return {
    commit,
    bun: process.versions['bun'] ?? 'unknown',
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpu: cpus[0]?.model.trim() ?? 'unknown',
    cores: String(cpus.length),
    samples: String(SAMPLES),
  };
}

const rsa = await signingFixture('RS256');
const decoyPool = await Promise.all(
  Array.from(
    { length: 15 },
    async (_unused, index) =>
      await signingFixture(index % 2 === 0 ? 'RS256' : 'ES256'),
  ),
);
const signed = await assertion(rsa, 'RS256', 'key-0');

const rows = [];
for (const cardinality of CARDINALITIES) {
  const keys: PublicJsonWebKey[] = [
    { ...rsa.publicJwk, kid: 'key-0' },
    ...decoyPool
      .slice(0, Math.max(0, cardinality - 1))
      .map((fixture, index) => ({
        ...fixture.publicJwk,
        kid: `key-${index + 1}`,
      })),
  ];
  rows.push(
    await measure('real-crypto', new JoseUserAssertionCrypto(), keys, signed),
  );
  rows.push(await measure('selection-only', selectionOnlyCrypto, keys, signed));
}

console.log(JSON.stringify({ provenance: provenance(), rows }, null, 2));
