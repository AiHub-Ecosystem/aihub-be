import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  EVALUATE_EVIDENCE_CUTOFF_DATE,
  findViolations,
  fullTrackerArgs,
  parseOpenIssues,
  parseTarget,
  parseTrackerPages,
  targetIssueArgs,
  trackerQuery,
} from './check-issue-triage.mjs';

/**
 * @param {{number?: number, title?: string, body?: string | null, createdAt?: string, labels?: string[], milestone?: {id: number, title: string} | null, pull_request?: object}} [options]
 */
function issue({
  number = 1,
  title = 't',
  body,
  createdAt,
  labels = [],
  milestone = { id: 1, title: 'M' },
  pull_request,
} = {}) {
  return {
    number,
    title,
    ...(body !== undefined ? { body } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    labels: labels.map((name) => ({ name })),
    ...(milestone ? { milestone } : {}),
    ...(pull_request ? { pull_request } : {}),
  };
}

await test('well-formed ready issue passes', () => {
  assert.deepEqual(
    findViolations([issue({ labels: ['ready-for-agent', 'P2'] })]),
    [],
  );
});

await test('parses GitHub open issues and rejects malformed label data', () => {
  assert.deepEqual(
    parseOpenIssues('[{"number":1,"title":"t","labels":[{"name":"P1"}]}]'),
    [{ number: 1, title: 't', labels: [{ name: 'P1' }] }],
  );
  assert.throws(
    () => parseOpenIssues('[{"number":1,"title":"t","labels":[null]}]'),
    /invalid issue/,
  );
});

await test('missing milestone is flagged', () => {
  const v = findViolations([
    issue({ labels: ['ready-for-agent', 'P2'], milestone: null }),
  ]);
  assert.equal(v.length, 1);
  assert.ok(v[0].reasons.some((r) => r.includes('no milestone')));
});

await test('no triage role is flagged', () => {
  const v = findViolations([issue({ labels: ['P1'] })]);
  assert.ok(v[0].reasons.some((r) => r.includes('no triage role')));
});

await test('multiple roles are flagged', () => {
  const v = findViolations([
    issue({ labels: ['ready-for-agent', 'needs-triage', 'P1'] }),
  ]);
  assert.ok(v[0].reasons.some((r) => r.includes('multiple triage roles')));
});

await test('multiple priorities are flagged', () => {
  const v = findViolations([
    issue({ labels: ['ready-for-agent', 'P1', 'P2'] }),
  ]);
  assert.ok(v[0].reasons.some((r) => r.includes('multiple priority labels')));
});

await test('ready-for-* without a priority is flagged', () => {
  const v = findViolations([issue({ labels: ['ready-for-human'] })]);
  assert.ok(v[0].reasons.some((r) => r.includes('without a priority')));
});

await test('needs-triage without a priority is allowed (not yet prioritised)', () => {
  assert.deepEqual(findViolations([issue({ labels: ['needs-triage'] })]), []);
});

await test('needs-info without a priority is allowed', () => {
  assert.deepEqual(findViolations([issue({ labels: ['needs-info'] })]), []);
});

await test('pull requests are skipped', () => {
  assert.deepEqual(
    findViolations([issue({ pull_request: {}, labels: [] })]),
    [],
  );
});

await test('reads a --target issue number', () => {
  assert.equal(parseTarget(['--target', '1613']), 1613);
  assert.equal(parseTarget([]), undefined);
  assert.throws(() => parseTarget(['--target', '0']), /positive issue number/);
});

await test('queries only the fields the audit reads', () => {
  assert.match(trackerQuery, /number/);
  assert.match(trackerQuery, /title/);
  assert.match(trackerQuery, /body/);
  assert.match(trackerQuery, /createdAt/);
  assert.match(trackerQuery, /labels\(first:100\)\{nodes\{name\}\}/);
  assert.match(trackerQuery, /milestone\{number\}/);
  assert.doesNotMatch(trackerQuery, /\bcomments\b|\buser\b|\bauthor\b/);
  assert.match(trackerQuery, /\$endCursor:String/);
  assert.match(targetIssueArgs(1425).join(' '), /body,createdAt:\.created_at/);
});

await test('parses narrow paginated GraphQL pages', () => {
  const page = JSON.stringify({
    data: {
      repository: {
        issues: {
          nodes: [
            {
              number: 1,
              title: 't',
              labels: { nodes: [{ name: 'ready-for-agent' }] },
              milestone: { number: 12 },
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    },
  });

  assert.deepEqual(parseTrackerPages(`[${page}]`), [
    {
      number: 1,
      title: 't',
      labels: [{ name: 'ready-for-agent' }],
      milestone: { number: 12 },
    },
  ]);
});

await test('tracker requests never use a cached response (#2330)', () => {
  assert.ok(!fullTrackerArgs('AiHub-Ecosystem/aihub-be').includes('--cache'));
  assert.ok(!targetIssueArgs(2330).includes('--cache'));
});

/**
 * @param {readonly unknown[]} nodes
 * @param {boolean} hasNextPage
 * @param {string | null} endCursor
 */
function trackerPage(nodes, hasNextPage, endCursor) {
  return JSON.stringify({
    data: {
      repository: { issues: { nodes, pageInfo: { hasNextPage, endCursor } } },
    },
  });
}

await test('parses a complete multi-page chain', () => {
  const raw = `[${trackerPage([{ number: 1, title: 'a' }], true, 'cursor-1')},${trackerPage([{ number: 2, title: 'b' }], false, null)}]`;

  assert.deepEqual(
    parseTrackerPages(raw).map((parsed) => parsed.number),
    [1, 2],
  );
});

await test('rejects an empty tracker response instead of passing', () => {
  assert.throws(() => parseTrackerPages('[]'), /must contain issue pages/);
});

await test('rejects a truncated or overrun page chain', () => {
  const truncated = `[${trackerPage([{ number: 1, title: 'a' }], true, 'cursor-1')}]`;
  assert.throws(() => parseTrackerPages(truncated), /incomplete page chain/);

  const overrun = `[${trackerPage([{ number: 1, title: 'a' }], false, null)},${trackerPage([{ number: 2, title: 'b' }], false, null)}]`;
  assert.throws(() => parseTrackerPages(overrun), /incomplete page chain/);
});

await test('the static job runs this suite in CI (#1786)', () => {
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  const start = workflow.indexOf('\n  static:');
  const staticJob = workflow.slice(start, workflow.indexOf('\n  test:', start));
  assert.ok(
    staticJob.includes('bun run test:issue-triage'),
    'the static job must run bun run test:issue-triage',
  );
});

await test('exempts evaluate issues created before the cut-off date (#1425)', () => {
  const beforeCutoff = new Date(
    Date.parse(`${EVALUATE_EVIDENCE_CUTOFF_DATE}T00:00:00Z`) - 1000,
  ).toISOString();
  assert.deepEqual(
    findViolations([
      issue({
        title:
          'Performance: evaluate 5-10x faster RingBuffer (99% lower latency)',
        body: 'Speculative backlog item without repo paths, issues, or ADRs.',
        createdAt: beforeCutoff,
        labels: ['ready-for-agent', 'P3'],
      }),
    ]),
    [],
  );
});

await test('flags new evaluate issues lacking repository evidence (#1425)', () => {
  const atCutoff = `${EVALUATE_EVIDENCE_CUTOFF_DATE}T00:00:00Z`;
  const missingAll = findViolations([
    issue({
      title: 'Auth: evaluate session token cache',
      body: 'Mentions src/ and docs/ generally, no ADR, and https://example.com/docs/guide.',
      createdAt: atCutoff,
      labels: ['ready-for-agent', 'P3'],
    }),
  ]);
  assert.equal(missingAll.length, 1);
  assert.match(missingAll[0].reasons[0], /repository path/);
  assert.match(missingAll[0].reasons[0], /issue reference/);
  assert.match(missingAll[0].reasons[0], /ADR number/);
});

await test('accepts new evaluate issues naming a repo path, issue ref, or ADR (#1425)', () => {
  const afterCutoff = '2099-01-01T00:00:00Z';
  assert.deepEqual(
    findViolations([
      issue({
        number: 1,
        title: 'Auth: evaluate MFA helper',
        body: 'Measured in `src/modules/auth/mfa/application/mfa-policy.ts`.',
        createdAt: afterCutoff,
        labels: ['needs-triage'],
      }),
      issue({
        number: 2,
        title: 'Gateway: evaluate follow-up on #2153',
        body: 'Follow-up to #2153.',
        createdAt: afterCutoff,
        labels: ['needs-triage'],
      }),
      issue({
        number: 3,
        title: 'Modules: evaluate layout boundaries',
        body: 'Aligned with ADR-0232.',
        createdAt: afterCutoff,
        labels: ['needs-triage'],
      }),
    ]),
    [],
  );
});

await test('flags numeric results in new evaluate titles and skips non-results (#1425)', () => {
  const atCutoff = `${EVALUATE_EVIDENCE_CUTOFF_DATE}T00:00:00Z`;
  const withPercent = findViolations([
    issue({
      number: 10,
      title: 'Ops: evaluate cutting blast radius by 96%',
      body: 'Follow up on #2153.',
      createdAt: atCutoff,
      labels: ['ready-for-agent', 'P3'],
    }),
    issue({
      number: 11,
      title: 'Speaking: evaluate 5-10x faster worker loop',
      body: 'See src/modules/speaking/grading/application/grading-policy.ts.',
      createdAt: atCutoff,
      labels: ['ready-for-agent', 'P3'],
    }),
  ]);
  assert.equal(withPercent.length, 2);
  assert.match(withPercent[0].reasons[0], /96%/);
  assert.match(withPercent[0].reasons[0], /move the number into the body/i);
  assert.match(withPercent[0].reasons[0], /source/i);
  assert.match(withPercent[1].reasons[0], /5-10x/);
  assert.match(withPercent[1].reasons[0], /move the number into the body/i);

  assert.deepEqual(
    findViolations([
      issue({
        number: 12,
        title: 'Infra: evaluate Express 4.x, 0x1a hex, p95, and x86 handling',
        body: 'Measured in ops/nginx/aihub.conf.',
        createdAt: atCutoff,
        labels: ['ready-for-agent', 'P3'],
      }),
      issue({
        number: 13,
        title: 'Perf: keep p95 under 99% SLA',
        body: 'Unrelated non-research issue.',
        createdAt: atCutoff,
        labels: ['ready-for-agent', 'P3'],
      }),
    ]),
    [],
  );
});
