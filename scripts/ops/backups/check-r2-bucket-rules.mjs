#!/usr/bin/env node
// Compares live Cloudflare R2 lifecycle and object-lock rules against the
// versioned expected file ops/backups/r2-bucket-rules.json (#2450, #2454).
// Uses only Node built-ins; never prints the Cloudflare API token.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const EXPECTED_RULES_PATH = 'ops/backups/r2-bucket-rules.json';
export const DEFAULT_TIMEOUT_MS = 15_000;
const API_BASE = 'https://api.cloudflare.com/client/v4';

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {Record<string, unknown>} rule
 * @returns {{ key: string, enabled: boolean, detail: string }}
 */
function normalizeLifecycleRule(rule) {
  const conditions = isRecord(rule['conditions']) ? rule['conditions'] : {};
  const prefix =
    typeof conditions['prefix'] === 'string' ? conditions['prefix'] : '';
  const enabled = rule['enabled'] === true;
  const hasDelete = isRecord(rule['deleteObjectsTransition']);
  const hasAbort = isRecord(rule['abortMultipartUploadsTransition']);
  const hasStorage = Array.isArray(rule['storageClassTransitions'])
    ? rule['storageClassTransitions'].length > 0
    : rule['storageClassTransitions'] !== undefined;

  /** @type {string} */
  let kind = 'unknown';
  /** @type {unknown} */
  let condition;
  if (hasDelete && !hasAbort && !hasStorage) {
    kind = 'delete';
    condition = /** @type {Record<string, unknown>} */ (
      rule['deleteObjectsTransition']
    )['condition'];
  } else if (hasAbort && !hasDelete && !hasStorage) {
    kind = 'abort_multipart';
    condition = /** @type {Record<string, unknown>} */ (
      rule['abortMultipartUploadsTransition']
    )['condition'];
  } else {
    kind = 'other';
  }
  const condType =
    isRecord(condition) && typeof condition['type'] === 'string'
      ? condition['type']
      : 'unknown';
  const maxAge =
    isRecord(condition) && typeof condition['maxAge'] === 'number'
      ? condition['maxAge']
      : null;
  const key = `lifecycle:${kind}:${prefix}`;
  const detail =
    kind === 'other'
      ? `unsupported_transitions`
      : `type=${condType},maxAge=${String(maxAge)}`;
  return { key, enabled, detail };
}

/**
 * @param {Record<string, unknown>} rule
 * @returns {{ key: string, enabled: boolean, detail: string }}
 */
function normalizeLockRule(rule) {
  const prefix = typeof rule['prefix'] === 'string' ? rule['prefix'] : '';
  const enabled = rule['enabled'] === true;
  const condition = isRecord(rule['condition']) ? rule['condition'] : {};
  const condType =
    typeof condition['type'] === 'string' ? condition['type'] : 'unknown';
  const maxAgeSeconds =
    typeof condition['maxAgeSeconds'] === 'number'
      ? condition['maxAgeSeconds']
      : null;
  return {
    key: `lock:${prefix}`,
    enabled,
    detail: `type=${condType},maxAgeSeconds=${String(maxAgeSeconds)}`,
  };
}

/**
 * @param {string} label
 * @param {readonly unknown[]} expectedRules
 * @param {readonly unknown[]} liveRules
 * @param {(rule: Record<string, unknown>) => { key: string, enabled: boolean, detail: string }} normalize
 * @returns {string[]}
 */
function diffRuleList(label, expectedRules, liveRules, normalize) {
  /** @type {string[]} */
  const problems = [];
  /** @type {Map<string, { key: string, enabled: boolean, detail: string }>} */
  const expectedByKey = new Map();
  for (const raw of expectedRules) {
    if (!isRecord(raw)) {
      problems.push(`${label}: invalid expected rule entry`);
      continue;
    }
    const norm = normalize(raw);
    if (expectedByKey.has(norm.key)) {
      problems.push(`${label}: duplicate expected rule ${norm.key}`);
      continue;
    }
    expectedByKey.set(norm.key, norm);
  }

  /** @type {Map<string, { key: string, enabled: boolean, detail: string }>} */
  const liveByKey = new Map();
  for (const raw of liveRules) {
    if (!isRecord(raw)) {
      problems.push(`${label}: invalid live rule entry`);
      continue;
    }
    const norm = normalize(raw);
    if (liveByKey.has(norm.key)) {
      problems.push(`${label}: duplicate live rule ${norm.key}`);
      continue;
    }
    liveByKey.set(norm.key, norm);
  }

  for (const [key, exp] of expectedByKey.entries()) {
    const live = liveByKey.get(key);
    if (live === undefined) {
      problems.push(`${label}: missing rule ${key} (${exp.detail})`);
      continue;
    }
    if (!live.enabled && exp.enabled) {
      problems.push(`${label}: disabled rule ${key}`);
      continue;
    }
    if (live.enabled !== exp.enabled || live.detail !== exp.detail) {
      problems.push(
        `${label}: different rule ${key} (expected ${exp.detail}, enabled=${String(exp.enabled)}; live ${live.detail}, enabled=${String(live.enabled)})`,
      );
    }
  }
  for (const key of liveByKey.keys()) {
    if (!expectedByKey.has(key)) {
      problems.push(`${label}: extra rule ${key}`);
    }
  }
  return problems.sort();
}

/**
 * Compares expected and live R2 lifecycle and lock rule lists regardless of order.
 * @param {{ lifecycle: { rules: readonly unknown[] }, lock: { rules: readonly unknown[] } }} expected
 * @param {{ lifecycle: readonly unknown[], lock: readonly unknown[] }} live
 * @returns {string[]}
 */
export function compareBucketRules(expected, live) {
  return [
    ...diffRuleList(
      'lifecycle',
      expected.lifecycle.rules,
      live.lifecycle,
      normalizeLifecycleRule,
    ),
    ...diffRuleList('lock', expected.lock.rules, live.lock, normalizeLockRule),
  ];
}

/**
 * @param {string} text
 * @param {string} secret
 * @returns {string}
 */
function scrubSecret(text, secret) {
  return secret.length > 0 ? text.split(secret).join('[redacted]') : text;
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isTimeoutError(error) {
  return (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  );
}

/**
 * @param {string} url
 * @param {string} label
 * @param {string} token
 * @param {typeof fetch} fetchImpl
 * @param {number} timeoutMs
 * @returns {Promise<{ ok: true, rules: unknown[] } | { ok: false, reason: 'timeout' | 'api_error' | 'invalid_response', message: string }>}
 */
async function fetchRuleList(url, label, token, fetchImpl, timeoutMs) {
  /** @type {Response} */
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isTimeoutError(error)) {
      return {
        ok: false,
        reason: 'timeout',
        message: `${label}: Cloudflare API request timed out after ${timeoutMs}ms`,
      };
    }
    const rawMessage = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: 'api_error',
      message: `${label}: Cloudflare API request failed (${scrubSecret(rawMessage, token)})`,
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      reason: 'api_error',
      message: `${label}: Cloudflare API answered HTTP ${response.status}`,
    };
  }

  /** @type {unknown} */
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    if (isTimeoutError(error)) {
      return {
        ok: false,
        reason: 'timeout',
        message: `${label}: Cloudflare API response body timed out after ${timeoutMs}ms`,
      };
    }
    return {
      ok: false,
      reason: 'invalid_response',
      message: `${label}: Cloudflare API returned invalid JSON`,
    };
  }

  if (!isRecord(payload) || payload['success'] !== true) {
    const codes =
      isRecord(payload) && Array.isArray(payload['errors'])
        ? payload['errors']
            .flatMap((entry) =>
              isRecord(entry) &&
              (typeof entry['code'] === 'number' ||
                typeof entry['code'] === 'string')
                ? [String(entry['code'])]
                : [],
            )
            .join(',')
        : '';
    return {
      ok: false,
      reason: 'api_error',
      message: `${label}: Cloudflare API reported success=false${codes ? ` (codes=${codes})` : ''}`,
    };
  }

  const result = payload['result'];
  if (!isRecord(result) || !Array.isArray(result['rules'])) {
    return {
      ok: false,
      reason: 'invalid_response',
      message: `${label}: Cloudflare API response missing result.rules array`,
    };
  }
  return { ok: true, rules: result['rules'] };
}

/**
 * @param {{
 *   expected: { lifecycle: { rules: readonly unknown[] }, lock: { rules: readonly unknown[] } },
 *   accountId: string,
 *   bucket: string,
 *   token: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 * }} params
 * @returns {Promise<{ ok: boolean, reason: 'ok' | 'drift' | 'timeout' | 'api_error' | 'invalid_response', problems: string[] }>}
 */
export async function checkBucketRules({
  expected,
  accountId,
  bucket,
  token,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const base = `${API_BASE}/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket)}`;
  const lifecycle = await fetchRuleList(
    `${base}/lifecycle`,
    'lifecycle',
    token,
    fetchImpl,
    timeoutMs,
  );
  if (!lifecycle.ok) {
    return {
      ok: false,
      reason: lifecycle.reason,
      problems: [lifecycle.message],
    };
  }
  const lock = await fetchRuleList(
    `${base}/lock`,
    'lock',
    token,
    fetchImpl,
    timeoutMs,
  );
  if (!lock.ok) {
    return { ok: false, reason: lock.reason, problems: [lock.message] };
  }
  const problems = compareBucketRules(expected, {
    lifecycle: lifecycle.rules,
    lock: lock.rules,
  });
  return {
    ok: problems.length === 0,
    reason: problems.length === 0 ? 'ok' : 'drift',
    problems,
  };
}

/** @returns {Promise<void>} */
async function main() {
  const missing = ['R2_ACCOUNT_ID', 'R2_BUCKET', 'CLOUDFLARE_API_TOKEN'].filter(
    (name) => !(process.env[name] ?? '').trim(),
  );
  if (missing.length > 0) {
    for (const name of missing) {
      console.error(`bucket-rules failed reason=missing_env name=${name}`);
    }
    process.exitCode = 1;
    return;
  }

  const expected =
    /** @type {{ lifecycle: { rules: readonly unknown[] }, lock: { rules: readonly unknown[] } }} */ (
      JSON.parse(readFileSync(join(process.cwd(), EXPECTED_RULES_PATH), 'utf8'))
    );
  const accountId = (process.env['R2_ACCOUNT_ID'] ?? '').trim();
  const bucket = (process.env['R2_BUCKET'] ?? '').trim();
  const token = (process.env['CLOUDFLARE_API_TOKEN'] ?? '').trim();

  const outcome = await checkBucketRules({
    expected,
    accountId,
    bucket,
    token,
  });
  if (!outcome.ok) {
    console.error(`bucket-rules failed reason=${outcome.reason}`);
    for (const problem of outcome.problems) {
      console.error(scrubSecret(problem, token));
    }
    process.exitCode = 1;
    return;
  }
  console.log('bucket-rules: OK');
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
