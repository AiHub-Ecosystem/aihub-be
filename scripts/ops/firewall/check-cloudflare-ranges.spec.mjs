import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cloudflareRangeProblems } from './check-cloudflare-ranges.mjs';

/** @param {string[]} ranges @returns {string} */
function host(...ranges) {
  return [
    'server {',
    '    real_ip_header CF-Connecting-IP;',
    ...ranges.map((range) => `    set_real_ip_from ${range};`),
    '}',
  ].join('\n');
}

await test('passes when both hosts trust the same ranges as Cloudflare publishes', () => {
  assert.deepEqual(
    cloudflareRangeProblems(
      {
        api: host('173.245.48.0/20', '2400:cb00::/32'),
        sandbox: host('2400:cb00::/32', '173.245.48.0/20'),
      },
      ['173.245.48.0/20', '2400:cb00::/32'],
    ),
    [],
  );
});

await test('reports a host whose ranges differ from the other', () => {
  assert.deepEqual(
    cloudflareRangeProblems({
      api: host('173.245.48.0/20'),
      sandbox: host('103.21.244.0/22'),
    }),
    ['sandbox: trusted ranges differ from api'],
  );
});

await test('reports a host that trusts no edge or reads no CF-Connecting-IP', () => {
  assert.deepEqual(
    cloudflareRangeProblems({
      api: host('173.245.48.0/20'),
      sandbox: 'server {\n    set_real_ip_from 173.245.48.0/20;\n}',
    }),
    [
      'sandbox: needs real_ip_header CF-Connecting-IP and set_real_ip_from ranges',
    ],
  );
});

await test('reports drift from the published lists in both directions', () => {
  assert.deepEqual(
    cloudflareRangeProblems(
      {
        api: host('173.245.48.0/20', '199.27.128.0/21'),
        sandbox: host('173.245.48.0/20', '199.27.128.0/21'),
      },
      ['173.245.48.0/20', '2a06:98c0::/29'],
    ),
    [
      'Cloudflare publishes ranges nginx does not trust; compare with https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6',
      'nginx trusts ranges Cloudflare no longer publishes: 199.27.128.0/21',
    ],
  );
});
