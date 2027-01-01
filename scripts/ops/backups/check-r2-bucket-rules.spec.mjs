import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  EXPECTED_RULES_PATH,
  checkBucketRules,
  compareBucketRules,
} from './check-r2-bucket-rules.mjs';

const TOKEN = 'cf-secret-token-sentinel';
const expected =
  /** @type {{ lifecycle: { rules: readonly unknown[] }, lock: { rules: readonly unknown[] } }} */ (
    JSON.parse(readFileSync(join(process.cwd(), EXPECTED_RULES_PATH), 'utf8'))
  );

// Fixtures built from the live Cloudflare CLI shapes recorded in #2454.
const liveLifecycle = [
  {
    id: 'Default Multipart Abort Rule',
    enabled: true,
    conditions: {},
    abortMultipartUploadsTransition: {
      condition: { type: 'Age', maxAge: 604800 },
    },
  },
  {
    id: 'expire-hourly',
    enabled: true,
    conditions: { prefix: 'hourly/' },
    deleteObjectsTransition: { condition: { type: 'Age', maxAge: 172800 } },
  },
  {
    id: 'expire-daily',
    enabled: true,
    conditions: { prefix: 'daily/' },
    deleteObjectsTransition: { condition: { type: 'Age', maxAge: 2592000 } },
  },
  {
    id: 'expire-monthly',
    enabled: true,
    conditions: { prefix: 'monthly/' },
    deleteObjectsTransition: { condition: { type: 'Age', maxAge: 31536000 } },
  },
  {
    id: 'expire-journal',
    enabled: true,
    conditions: { prefix: 'journal/' },
    deleteObjectsTransition: { condition: { type: 'Age', maxAge: 34560000 } },
  },
  {
    id: 'expire-vault',
    enabled: true,
    conditions: { prefix: 'vault/' },
    deleteObjectsTransition: { condition: { type: 'Age', maxAge: 34560000 } },
  },
];

const liveLocks = [
  {
    id: 'lock-hourly',
    enabled: true,
    prefix: 'hourly/',
    condition: { type: 'Age', maxAgeSeconds: 172800 },
  },
  {
    id: 'lock-daily',
    enabled: true,
    prefix: 'daily/',
    condition: { type: 'Age', maxAgeSeconds: 2592000 },
  },
  {
    id: 'lock-monthly',
    enabled: true,
    prefix: 'monthly/',
    condition: { type: 'Age', maxAgeSeconds: 31536000 },
  },
  {
    id: 'lock-journal',
    enabled: true,
    prefix: 'journal/',
    condition: { type: 'Age', maxAgeSeconds: 34560000 },
  },
  {
    id: 'lock-vault',
    enabled: true,
    prefix: 'vault/',
    condition: { type: 'Age', maxAgeSeconds: 34560000 },
  },
];

/**
 * @param {unknown[]} lifecycleRules
 * @param {unknown[]} lockRules
 */
function makeOkFetch(lifecycleRules, lockRules) {
  return async (/** @type {string | URL | Request} */ url) => {
    const text = url instanceof Request ? url.url : String(url);
    assert.match(text, /\/(lifecycle|lock)$/);
    const rules = text.endsWith('/lifecycle') ? lifecycleRules : lockRules;
    return new Response(
      JSON.stringify({
        success: true,
        errors: [],
        messages: [],
        result: { rules },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
}

void test('accepts equal rules and reordered rules regardless of rule id', async () => {
  assert.deepEqual(
    compareBucketRules(expected, {
      lifecycle: liveLifecycle,
      lock: liveLocks,
    }),
    [],
  );
  const reordered = await checkBucketRules({
    expected,
    accountId: 'acct',
    bucket: 'aihub-backups',
    token: TOKEN,
    fetchImpl: /** @type {typeof fetch} */ (
      makeOkFetch(
        [...liveLifecycle]
          .reverse()
          .map((rule) => ({ ...rule, id: 'renamed' })),
        [...liveLocks].reverse().map((rule) => ({ ...rule, id: 'renamed' })),
      )
    ),
  });
  assert.deepEqual(reordered, { ok: true, reason: 'ok', problems: [] });
});

void test('fails on missing lock rules (including today with only lock-journal)', () => {
  const problems = compareBucketRules(expected, {
    lifecycle: liveLifecycle,
    lock: [liveLocks[3]],
  });
  assert.deepEqual(problems, [
    'lock: missing rule lock:daily/ (type=Age,maxAgeSeconds=2592000)',
    'lock: missing rule lock:hourly/ (type=Age,maxAgeSeconds=172800)',
    'lock: missing rule lock:monthly/ (type=Age,maxAgeSeconds=31536000)',
    'lock: missing rule lock:vault/ (type=Age,maxAgeSeconds=34560000)',
  ]);
});

void test('fails on a disabled rule', () => {
  const problems = compareBucketRules(expected, {
    lifecycle: liveLifecycle.map((rule) =>
      rule.id === 'expire-daily' ? { ...rule, enabled: false } : rule,
    ),
    lock: liveLocks,
  });
  assert.deepEqual(problems, [
    'lifecycle: disabled rule lifecycle:delete:daily/',
  ]);
});

void test('fails on a changed retention age', () => {
  const problems = compareBucketRules(expected, {
    lifecycle: liveLifecycle,
    lock: liveLocks.map((rule) =>
      rule.id === 'lock-journal'
        ? { ...rule, condition: { type: 'Age', maxAgeSeconds: 86400 } }
        : rule,
    ),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? '', /lock: different rule lock:journal\//);
});

void test('fails on an extra rule', () => {
  const problems = compareBucketRules(expected, {
    lifecycle: [
      ...liveLifecycle,
      {
        id: 'expire-temp',
        enabled: true,
        conditions: { prefix: 'tmp/' },
        deleteObjectsTransition: { condition: { type: 'Age', maxAge: 86400 } },
      },
    ],
    lock: liveLocks,
  });
  assert.deepEqual(problems, ['lifecycle: extra rule lifecycle:delete:tmp/']);
});

void test('reports API errors as reason=api_error without leaking the token', async () => {
  const httpError = await checkBucketRules({
    expected,
    accountId: 'acct',
    bucket: 'aihub-backups',
    token: TOKEN,
    fetchImpl: /** @type {typeof fetch} */ (
      async () => new Response(`denied ${TOKEN}`, { status: 403 })
    ),
  });
  assert.equal(httpError.ok, false);
  assert.equal(httpError.reason, 'api_error');
  assert.equal(httpError.problems.join(' ').includes(TOKEN), false);

  const envelopeError = await checkBucketRules({
    expected,
    accountId: 'acct',
    bucket: 'aihub-backups',
    token: TOKEN,
    fetchImpl: /** @type {typeof fetch} */ (
      async () =>
        new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 10000, message: `bad token ${TOKEN}` }],
            result: null,
          }),
          { status: 200 },
        )
    ),
  });
  assert.equal(envelopeError.ok, false);
  assert.equal(envelopeError.reason, 'api_error');
  assert.equal(envelopeError.problems.join(' ').includes(TOKEN), false);
});

void test('reports request timeout as reason=timeout without leaking the token', async () => {
  const outcome = await checkBucketRules({
    expected,
    accountId: 'acct',
    bucket: 'aihub-backups',
    token: TOKEN,
    fetchImpl: /** @type {typeof fetch} */ (
      async () => {
        const error = new Error(`aborted ${TOKEN}`);
        error.name = 'TimeoutError';
        throw error;
      }
    ),
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'timeout');
  assert.equal(outcome.problems.join(' ').includes(TOKEN), false);
});

void test('reports response body timeout during json() as reason=timeout', async () => {
  const outcome = await checkBucketRules({
    expected,
    accountId: 'acct',
    bucket: 'aihub-backups',
    token: TOKEN,
    fetchImpl: /** @type {typeof fetch} */ (
      async () =>
        /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: true,
            status: 200,
            json: async () => {
              const error = new Error(`body aborted ${TOKEN}`);
              error.name = 'TimeoutError';
              throw error;
            },
          })
        )
    ),
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'timeout');
  assert.equal(outcome.problems.join(' ').includes(TOKEN), false);
});
