/**
 * Hermetic mixed-load probe for ADR-0253 (#2397). One process, no network, no
 * database: the real UserAccessJwtGuard and the real RS256 verifier, with
 * in-memory account, revocation and rate-limit stand-ins. It measures how many
 * forged-signature tokens reach the verifier, process CPU, and the guard
 * latency a valid caller sees while forged tokens arrive, with the admission
 * unbounded (the behaviour before ADR-0253) and with the shipped limits.
 *
 * Run: bun run measure:user-access-verification-admission
 * Env: PROBE_SECONDS (per scenario, default 5), PROBE_ATTACK_CONCURRENCY (64).
 */
import { generateKeyPairSync } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import type { ExecutionContext } from '@nestjs/common';

import { AppError } from '@/common/errors/app-error';
import { UserAccessJwtGuard } from '@/modules/auth/public/web-sessions';
import {
  createInMemoryAuthState,
  seedAccount,
} from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import { InMemoryUserAccessTokenRevocationAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-access-token-revocation.adapter';
import { InMemoryUserAccountAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-account.adapter';
import { ALLOW_ALL_AUTH_RATE_LIMITER } from '@/modules/auth/testing/stubs/allow-all-auth-rate-limiter';
import { unboundedUserAccessVerificationAdmission } from '@/modules/auth/testing/stubs/unbounded-user-access-verification-admission';
import {
  USER_ACCESS_VERIFICATION_ADMISSION_LIMITS,
  UserAccessVerificationAdmission,
} from '@/modules/auth/web-sessions/application/access-token/user-access-verification-admission';
import { JoseUserAccessTokenService } from '@/modules/auth/web-sessions/infrastructure/jose-user-access-token.service';

import { summarizeLatency } from '../../user-access-token-revocation-benchmark/summary';

const SECONDS = Number(process.env['PROBE_SECONDS'] ?? '5');
const ATTACK_CONCURRENCY = Number(
  process.env['PROBE_ATTACK_CONCURRENCY'] ?? '64',
);
const USER_ID = 'usr_01J00000000000000000000000';
const VALID_ADDRESS = '192.0.2.10';
const CONFIG = {
  keyId: 'probe-key',
  issuer: 'https://probe.aihub.invalid',
  audience: 'aihub-probe',
  expiresInSeconds: 900,
  clockSkewSeconds: 60,
} as const;

function service(): JoseUserAccessTokenService {
  const privateKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ format: 'pem', type: 'pkcs8' })
    .toString();
  return new JoseUserAccessTokenService({ ...CONFIG, privateKeyPem });
}

function context(ip: string, token: string): ExecutionContext {
  const request = { ip, headers: { authorization: `Bearer ${token}` } };
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({ header: () => undefined }),
    }),
  } as unknown as ExecutionContext;
}

const yieldToEventLoop = async (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

async function measureCapacity(
  verifier: JoseUserAccessTokenService,
  forged: string,
): Promise<number> {
  const deadline = performance.now() + 2_000;
  let verified = 0;
  await Promise.all(
    Array.from({ length: ATTACK_CONCURRENCY }, async () => {
      while (performance.now() < deadline) {
        await verifier.verify(forged).catch(() => undefined);
        verified += 1;
      }
    }),
  );
  return Math.round(verified / 2);
}

async function scenario(input: {
  readonly name: string;
  readonly admission: UserAccessVerificationAdmission;
  readonly verifier: JoseUserAccessTokenService;
  readonly valid: string;
  readonly forged: string;
  readonly attackAddresses: number;
}) {
  const state = createInMemoryAuthState();
  seedAccount(state, {
    userId: USER_ID,
    email: 'probe@example.com',
    passwordHash: '$argon2id$fake',
    status: 'active',
  });
  let forgedVerifierStarts = 0;
  const guard = new UserAccessJwtGuard(
    {
      verify: async (token) => {
        if (token === input.forged) forgedVerifierStarts += 1;
        return input.verifier.verify(token);
      },
    },
    new InMemoryUserAccountAdapter(state),
    new InMemoryUserAccessTokenRevocationAdapter(),
    { mode: 'off', verifier: { verify: async () => undefined } },
    ALLOW_ALL_AUTH_RATE_LIMITER,
    input.admission,
  );
  const refusals: Record<string, number> = {};
  const validLatencyMs: number[] = [];
  let validAdmitted = 0;
  const deadline = performance.now() + SECONDS * 1_000;
  const cpuBefore = process.cpuUsage();
  const wallBefore = performance.now();

  const attackers = Array.from(
    { length: ATTACK_CONCURRENCY },
    async (_, worker) => {
      let sequence = worker;
      while (performance.now() < deadline) {
        const ip = `198.18.${(sequence % input.attackAddresses) >> 8}.${(sequence % input.attackAddresses) & 255}`;
        sequence += ATTACK_CONCURRENCY;
        await guard
          .canActivate(context(ip, input.forged))
          .catch((error: unknown) => {
            const code = error instanceof AppError ? error.code : 'OTHER';
            refusals[code] = (refusals[code] ?? 0) + 1;
          });
        await yieldToEventLoop();
      }
    },
  );
  const validCaller = (async () => {
    while (performance.now() < deadline) {
      const started = performance.now();
      const ok = await guard
        .canActivate(context(VALID_ADDRESS, input.valid))
        .catch(() => false);
      validLatencyMs.push(performance.now() - started);
      if (ok) validAdmitted += 1;
      await yieldToEventLoop();
    }
  })();
  await Promise.all([...attackers, validCaller]);

  const cpu = process.cpuUsage(cpuBefore);
  const wallMs = performance.now() - wallBefore;
  return {
    scenario: input.name,
    attackAddresses: input.attackAddresses,
    forgedVerifierStarts,
    forgedVerifierStartsPerSecond: Math.round(forgedVerifierStarts / SECONDS),
    refusals,
    processCpuPercentOfOneCore: Math.round(
      ((cpu.user + cpu.system) / 1_000 / wallMs) * 100,
    ),
    validAdmitted,
    validLatency: summarizeLatency(validLatencyMs),
  };
}

const verifier = service();
const valid = (await verifier.issue(USER_ID)).token;
const forged = (await service().issue(USER_ID)).token;
const capacity = await measureCapacity(verifier, forged);
const results = [];
for (const attackAddresses of [1, 4_096]) {
  results.push(
    await scenario({
      name: 'unbounded',
      admission: unboundedUserAccessVerificationAdmission(),
      verifier,
      valid,
      forged,
      attackAddresses,
    }),
    await scenario({
      name: 'shipped-limits',
      admission: new UserAccessVerificationAdmission(
        USER_ACCESS_VERIFICATION_ADMISSION_LIMITS,
      ),
      verifier,
      valid,
      forged,
      attackAddresses,
    }),
  );
}
process.stdout.write(
  `${JSON.stringify(
    {
      measuredAt: new Date().toISOString(),
      runtime: `bun ${process.versions['bun'] ?? 'unknown'}`,
      secondsPerScenario: SECONDS,
      attackConcurrency: ATTACK_CONCURRENCY,
      forgedVerificationsPerSecondCapacity: capacity,
      limits: USER_ACCESS_VERIFICATION_ADMISSION_LIMITS,
      results,
    },
    null,
    2,
  )}\n`,
);
