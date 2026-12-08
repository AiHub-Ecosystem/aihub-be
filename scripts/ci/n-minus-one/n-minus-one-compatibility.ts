import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import Redis from 'ioredis';
import { Pool, type PoolClient } from 'pg';

import { verifyDurableReads } from './probes/n-minus-one-durable-probes';
import { verifyIncompatibleJwksKeyFormat } from './probes/n-minus-one-jwks-key-format-probe';
import { queueUnrecognisedKindRow } from './probes/n-minus-one-outbox-probes';
import { verifyPasswordRolloutCompatibility } from './probes/n-minus-one-password-probes';
import { verifyRedisCompatibility } from './probes/n-minus-one-redis-probes';
import { verifyAdditiveVaultKeyRollback } from './probes/n-minus-one-vault-rehearsal';
import {
  CANDIDATE_PORT,
  COMPAT_DIR,
  DATABASE_URL,
  PREVIOUS_PORT,
  ROOT,
  USERNAME,
  USER_ID,
  assertNMinusOneGatePasses,
  check,
  expectStatus,
  imageConfig,
  jwt,
  organizationIdOf,
  request,
  required,
  runMigration,
  startImage,
  stopImage,
  stubState,
  waitFor,
  waitReady,
} from './runtime/n-minus-one-runtime';
import { requireSharedRedisEndpoints } from './runtime/redis-endpoint-compatibility';

/** Compares candidate and predecessor images to guard deploy and rollback behavior. */
async function main(): Promise<void> {
  const candidateImage = required('CANDIDATE_IMAGE');
  const previousImage = required('PREVIOUS_IMAGE');
  const candidateSha = required('CANDIDATE_SHA');
  const previousSha = required('PREVIOUS_SHA');
  const previousDigest = required('PREVIOUS_DIGEST');
  const previousTier = required('PREVIOUS_TIER');
  check(
    /^sha256:[a-f0-9]{64}$/u.test(previousDigest) &&
      previousImage.endsWith(`@${previousDigest}`),
    'previous image must be pinned to its verified manifest digest',
  );
  const report: string[] = [];
  const failures: string[] = [];
  let redisSummary: string[] = [];
  let stubs: ChildProcess | undefined;
  let database: Pool | undefined;
  let redis: Redis | undefined;
  let outboxClaimLock: PoolClient | undefined;
  let organizationId: string | undefined;

  const candidateDirectory = resolve(COMPAT_DIR, 'candidate');
  const previousDirectory = resolve(COMPAT_DIR, 'previous');
  mkdirSync(COMPAT_DIR, { recursive: true });
  check(
    existsSync(resolve(COMPAT_DIR, 'resend.crt')),
    'CI Resend certificate is missing',
  );
  check(
    existsSync(resolve(COMPAT_DIR, 'resend.key')),
    'CI Resend key is missing',
  );

  const candidateRedis = imageConfig(
    candidateDirectory,
    CANDIDATE_PORT,
    'ci-candidate',
    undefined,
  );
  imageConfig(
    previousDirectory,
    PREVIOUS_PORT,
    'ci-previous',
    candidateDirectory,
  );
  // N-1 copies the candidate's CI connection config, so both use this pre-override identity.
  const previousRedis = candidateRedis;
  try {
    let fixtureHeld = false;
    try {
      requireSharedRedisEndpoints(
        {
          ...previousRedis,
          url: 'redis://fixture.internal:6379/1',
        },
        {
          ...candidateRedis,
          url: 'redis://fixture.internal:6379/0',
        },
        previousSha,
        candidateSha,
      );
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.startsWith('RELEASE HOLD:')
      ) {
        throw error;
      }
      fixtureHeld = true;
    }
    check(
      fixtureHeld,
      'incompatible Redis fixture did not trigger the release hold',
    );
    report.push(
      `PASS: the /0-to-/1 Redis fixture triggered the held/drained gate before shared-state writes for N-1 ${previousSha} and N ${candidateSha}.`,
    );
    redisSummary = requireSharedRedisEndpoints(
      previousRedis,
      candidateRedis,
      previousSha,
      candidateSha,
    );

    database = new Pool({ connectionString: DATABASE_URL });
    redis = new Redis('redis://127.0.0.1:6379/0', {
      maxRetriesPerRequest: 1,
    });
    redis.on('error', () => undefined);
    await database.query('SELECT 1');
    await redis.ping();

    const writer = spawn(
      'node',
      ['scripts/ci/n-minus-one/runtime/n-minus-one-stubs.mjs'],
      {
        cwd: ROOT,
        env: { ...process.env, AIHUB_COMPAT_DIR: COMPAT_DIR },
        stdio: 'ignore',
      },
    );
    stubs = writer;
    await waitFor(
      stubState,
      (state) => Number.isInteger(state.writingCalls),
      'compatibility stubs did not start',
    );

    runMigration(candidateImage, candidateDirectory);
    await database.query('CREATE PUBLICATION aihub_email_delivery');
    await database.query(
      "SELECT pg_create_logical_replication_slot('aihub_email_delivery', 'pgoutput')",
    );
    await database.query(
      `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
       VALUES ($1, $2, 'active', now(), now())`,
      [USER_ID, USERNAME],
    );

    const userAccessKey = JSON.parse(
      readFileSync(resolve(candidateDirectory, 'runtime-secrets.json'), 'utf8'),
    ) as { 'user-access-jwt': { private_key_pem: string } };
    const candidateUserToken = jwt(
      userAccessKey['user-access-jwt'].private_key_pem,
      'aihub-user-api:production',
    );
    const previousLegacyUserToken = jwt(
      userAccessKey['user-access-jwt'].private_key_pem,
    );

    // Hold the shared poller lock so only N-1 can consume this candidate write.
    outboxClaimLock = await database.connect();
    await outboxClaimLock.query('BEGIN');
    await outboxClaimLock.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      ['auth-email-outbox-claim'],
    );

    // Candidate creates the organization and queued invitation before N-1 starts.
    startImage(candidateImage, 'aihub-compat-candidate', candidateDirectory);
    await waitReady(CANDIDATE_PORT, 'candidate image');
    const organizationCreateKey = `compat-org-${randomUUID()}`;
    const created = await request(CANDIDATE_PORT, 'POST', '/v1/organizations', {
      token: candidateUserToken,
      idempotencyKey: organizationCreateKey,
      body: { name: 'Release compatibility fixture' },
    });
    expectStatus(created, 201, 'candidate organization write');
    organizationId = organizationIdOf(created);
    await database.query(
      'UPDATE organizations SET max_concurrent = 1, monthly_request_quota = 3, hard_stop_on_quota = true WHERE id = $1',
      [organizationId],
    );
    const invitation = await request(
      CANDIDATE_PORT,
      'POST',
      `/v1/organizations/${organizationId}/invitations`,
      {
        token: candidateUserToken,
        idempotencyKey: `compat-invite-${randomUUID()}`,
        body: { email: 'rollback-compat@example.invalid', role: 'member' },
      },
    );
    expectStatus(invitation, 201, 'candidate email outbox write');
    await queueUnrecognisedKindRow(database);
    stopImage('aihub-compat-candidate');
    await outboxClaimLock.query('ROLLBACK');
    outboxClaimLock.release();
    outboxClaimLock = undefined;

    startImage(previousImage, 'aihub-compat-previous', previousDirectory);
    await waitReady(PREVIOUS_PORT, `previous ${previousTier} image`);
    const previousScopeProbe = await request(PREVIOUS_PORT, 'GET', '/v1/me', {
      token: candidateUserToken,
    });
    let previousUserToken = candidateUserToken;
    if (previousScopeProbe.status === 200) {
      report.push(
        'PASS: N-1 accepts the production scope-bound User Access JWT audience.',
      );
    } else {
      expectStatus(previousScopeProbe, 401, 'N-1 scope-bound audience probe');
      report.push(
        'WARNING: N-1 rejects the scope-bound User Access JWT audience; rollback restores legacy cross-scope acceptance until the scoped release is redeployed, and clients may need refresh or sign-in.',
      );
      previousUserToken = previousLegacyUserToken;
      const previousLegacyProbe = await request(
        PREVIOUS_PORT,
        'GET',
        '/v1/me',
        { token: previousUserToken },
      );
      expectStatus(previousLegacyProbe, 200, 'N-1 legacy audience probe');
      report.push('PASS: N-1 accepts the legacy User Access JWT audience.');
    }
    await verifyDurableReads({
      database,
      organizationCreateKey,
      organizationId,
      previousUserToken,
      previousSha,
      candidateSha,
      report,
      failures,
    });

    startImage(candidateImage, 'aihub-compat-candidate', candidateDirectory);
    await waitReady(CANDIDATE_PORT, 'restarted candidate image');
    const previousTokenProbe = await request(CANDIDATE_PORT, 'GET', '/v1/me', {
      token: previousLegacyUserToken,
    });
    expectStatus(previousTokenProbe, 401, 'candidate predecessor token probe');
    report.push(
      'PASS: candidate rejects the predecessor legacy User Access JWT audience.',
    );

    await verifyIncompatibleJwksKeyFormat({
      redis,
      report,
      previousSha,
      candidateSha,
    });
    await verifyPasswordRolloutCompatibility({
      database,
      previousSha,
      candidateSha,
      report,
    });
    await verifyRedisCompatibility({
      database,
      redis,
      organizationId,
      userToken: candidateUserToken,
      candidateHasIdentityCacheHmacKey:
        candidateRedis.identity_cache_hmac_key !== undefined,
      report,
      previousSha,
    });
    await verifyAdditiveVaultKeyRollback({
      previousImage,
      previousDirectory,
      previousSha,
      candidateSha,
      report,
      failures,
    });
  } catch (error) {
    failures.push(
      error instanceof Error ? error.message : 'N-1 compatibility check failed',
    );
  } finally {
    stopImage('aihub-compat-candidate');
    stopImage('aihub-compat-previous');
    const writer = stubs;
    if (writer !== undefined && writer.exitCode === null) {
      const exited = new Promise<void>((resolveExit) => {
        writer.once('exit', () => resolveExit());
      });
      writer.kill('SIGTERM');
      await Promise.race([
        exited,
        new Promise<void>((resolveTimeout) =>
          setTimeout(resolveTimeout, 5_000),
        ),
      ]);
    }
    if (outboxClaimLock !== undefined) {
      await outboxClaimLock.query('ROLLBACK').catch(() => undefined);
      outboxClaimLock.release();
    }
    await database?.end().catch(() => undefined);
    redis?.disconnect();
  }

  const summary = [
    '## N-1 release compatibility',
    '',
    `- Candidate image: \`${candidateSha}\``,
    `- Previous ${previousTier} image: \`${previousSha}@${previousDigest}\``,
    `- Redis endpoints: primary \`${redisSummary[0] ?? 'not checked'}\`, sandbox \`${redisSummary[1] ?? 'not checked'}\`, email rate \`${redisSummary[2] ?? 'not checked'}\``,
    ...report.map((line) => `- ${line}`),
    ...failures.map(
      (line) =>
        `- ${line.startsWith('FAIL:') || line.startsWith('RELEASE HOLD:') ? line : `FAIL: ${line}`}`,
    ),
    '',
    'ADR-0122 mixed-poller account-wide Resend circuit state remains an explicit limitation; this gate checks durable outbox readability and does not assert cross-version provider-outage ownership.',
    '',
  ].join('\n');
  process.stdout.write(summary.replaceAll(/\x60/g, ''));
  assertNMinusOneGatePasses(failures);
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : 'N-1 release compatibility failed',
  );
  process.exitCode = 1;
});
