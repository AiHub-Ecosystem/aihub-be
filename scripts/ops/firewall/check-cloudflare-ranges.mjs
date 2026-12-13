#!/usr/bin/env node
// The Cloudflare edge ranges nginx trusts for CF-Connecting-IP (ADR-0086,
// #2416) must be the same in both AIHUB hosts. With --remote they must also
// match Cloudflare's published lists: a range Cloudflare dropped would let its
// next owner spoof the caller, and a new one would key callers on the edge.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const AIHUB_HOSTS = [
  'ops/nginx/aihub-api.conf',
  'ops/nginx/sandbox.conf',
];
export const PUBLISHED_LISTS = [
  'https://www.cloudflare.com/ips-v4',
  'https://www.cloudflare.com/ips-v6',
];

/** @param {string} config @returns {string[]} */
function trustedRanges(config) {
  if (!/^\s*real_ip_header CF-Connecting-IP;\s*$/m.test(config)) return [];
  return [...config.matchAll(/^\s*set_real_ip_from (\S+);\s*$/gm)]
    .flatMap((match) => (match[1] === undefined ? [] : [match[1]]))
    .sort();
}

/**
 * @param {Record<string, string>} configs nginx config text by path
 * @param {string[]} [published] Cloudflare's ranges; omit for the offline check
 * @returns {string[]}
 */
export function cloudflareRangeProblems(configs, published) {
  /** @type {string[]} */
  const problems = [];
  /** @type {{ path: string, ranges: string[] } | undefined} */
  let reference;
  for (const [path, config] of Object.entries(configs)) {
    const ranges = trustedRanges(config);
    if (ranges.length === 0) {
      problems.push(
        `${path}: needs real_ip_header CF-Connecting-IP and set_real_ip_from ranges`,
      );
    } else if (reference === undefined) {
      reference = { path, ranges };
    } else if (ranges.join() !== reference.ranges.join()) {
      problems.push(`${path}: trusted ranges differ from ${reference.path}`);
    }
  }
  if (published !== undefined && reference !== undefined) {
    const trusted = reference.ranges;
    const missing = published.filter((range) => !trusted.includes(range));
    const stale = trusted.filter((range) => !published.includes(range));
    if (missing.length > 0) {
      problems.push(
        // The remote text stays out of the log; the lists name the ranges.
        `Cloudflare publishes ranges nginx does not trust; compare with ${PUBLISHED_LISTS.join(' and ')}`,
      );
    }
    if (stale.length > 0) {
      problems.push(
        `nginx trusts ranges Cloudflare no longer publishes: ${stale.join(', ')}`,
      );
    }
  }
  return problems;
}

/** @returns {Promise<string[]>} */
async function publishedRanges() {
  /** @type {string[]} */
  const ranges = [];
  for (const url of PUBLISHED_LISTS) {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    const lines = (await response.text()).split(/\s+/).filter(Boolean);
    if (lines.length === 0) throw new Error(`${url} returned no ranges`);
    ranges.push(...lines);
  }
  return ranges;
}

/** @returns {Promise<void>} */
async function main() {
  const configs = Object.fromEntries(
    AIHUB_HOSTS.map((path) => [
      path,
      readFileSync(join(process.cwd(), path), 'utf8'),
    ]),
  );
  const published = process.argv.includes('--remote')
    ? await publishedRanges()
    : undefined;
  const problems = cloudflareRangeProblems(configs, published);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exitCode = 1;
    return;
  }
  console.log(
    `cloudflare-ranges: OK${published === undefined ? '' : ' (matches Cloudflare)'}`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
