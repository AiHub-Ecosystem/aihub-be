import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ProviderContractError,
  fetchProviderContract,
  readBoundedBody,
} from './fetch.mjs';

const JSON_HEADERS = { 'content-type': 'application/json' };

/**
 * @param {string | Uint8Array | ReadableStream<Uint8Array> | null} body
 * @param {{ status?: number, headers?: Record<string, string> }} [options]
 */
function response(body, { status = 200, headers = JSON_HEADERS } = {}) {
  return new Response(body, { status, headers });
}

/**
 * @param {Response | (() => Response)} answer
 * @returns {typeof globalThis.fetch}
 */
function fetchOnce(answer) {
  return async (_url, options) => {
    assert.equal(options?.redirect, 'error');
    assert.ok(options?.signal instanceof AbortSignal);
    return typeof answer === 'function' ? answer() : answer;
  };
}

/** @param {Promise<unknown>} promise @param {string} kind */
async function rejects(promise, kind) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ProviderContractError);
    assert.equal(error.kind, kind);
    assert.doesNotMatch(error.message, /secret-provider-payload/);
    return true;
  });
}

void test('parses a valid document within the byte budget', async () => {
  const document = { openapi: '3.1.0', paths: {} };
  assert.deepEqual(
    await fetchProviderContract('https://provider.test/openapi.json', {
      fetch: fetchOnce(response(JSON.stringify(document))),
      maxBytes: 1_024,
    }),
    document,
  );
});

void test('refuses a streamed body past the byte ceiling and cancels it', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(700));
    },
    cancel() {
      cancelled = true;
    },
  });
  await rejects(readBoundedBody(response(body), 1_000), 'too-large');
  assert.equal(cancelled, true);
});

void test('refuses a declared oversized body without reading it', async () => {
  await rejects(
    fetchProviderContract('https://provider.test/openapi.json', {
      fetch: fetchOnce(
        response('{}', {
          headers: { ...JSON_HEADERS, 'content-length': '999999' },
        }),
      ),
      maxBytes: 10,
    }),
    'too-large',
  );
});

void test('refuses compressed expansion past the decoded ceiling', async () => {
  // fetch hands the caller the decoded body, so this stream stands for the
  // expansion of a small gzip response: the cap must apply to what arrives.
  const expanded = new Response(
    new ReadableStream({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(2_000)));
      },
    }),
    { headers: { ...JSON_HEADERS, 'content-encoding': 'gzip' } },
  );
  await rejects(
    fetchProviderContract('https://provider.test/openapi.json', {
      fetch: fetchOnce(expanded),
      maxBytes: 1_000,
    }),
    'too-large',
  );
});

void test('refuses invalid JSON without echoing the body', async () => {
  await rejects(
    fetchProviderContract('https://provider.test/openapi.json', {
      fetch: fetchOnce(response('secret-provider-payload{')),
    }),
    'invalid-json',
  );
});

void test('refuses a non-2xx answer by status only', async () => {
  await rejects(
    fetchProviderContract('https://provider.test/openapi.json', {
      fetch: fetchOnce(response('secret-provider-payload', { status: 503 })),
    }),
    'status',
  );
});

void test('refuses an unexpected content encoding', async () => {
  await rejects(
    fetchProviderContract('https://provider.test/openapi.json', {
      fetch: fetchOnce(
        response('{}', {
          headers: { ...JSON_HEADERS, 'content-encoding': 'zstd' },
        }),
      ),
    }),
    'content-encoding',
  );
});

void test('refuses a non-JSON content type', async () => {
  await rejects(
    fetchProviderContract('https://provider.test/openapi.json', {
      fetch: fetchOnce(
        response('{}', { headers: { 'content-type': 'text/html' } }),
      ),
    }),
    'content-type',
  );
});

void test('reports a timeout without the provider body', async () => {
  await rejects(
    fetchProviderContract('https://provider.test/openapi.json', {
      fetch: async () => {
        throw Object.assign(new Error('secret-provider-payload'), {
          name: 'TimeoutError',
        });
      },
    }),
    'timeout',
  );
});

void test('reports fetch and stream errors without their messages', async () => {
  await rejects(
    fetchProviderContract('https://provider.test/openapi.json', {
      fetch: async () => {
        throw new Error('secret-provider-payload');
      },
    }),
    'fetch',
  );
  const brokenBody = new Response(
    new ReadableStream({
      pull() {
        throw new Error('secret-provider-payload');
      },
    }),
    { headers: JSON_HEADERS },
  );
  await rejects(
    fetchProviderContract('https://provider.test/openapi.json', {
      fetch: fetchOnce(brokenBody),
    }),
    'fetch',
  );
});
