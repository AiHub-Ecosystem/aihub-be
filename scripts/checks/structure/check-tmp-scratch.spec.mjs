import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  collectScratchCandidates,
  findTmpScratchViolations,
} from './check-tmp-scratch.mjs';

await test('passes on a clean tree (#1569)', () => {
  assert.deepEqual(
    findTmpScratchViolations([
      'src/app.module.ts',
      'scripts/checks/structure/check-tmp-scratch.mjs',
      'test/support/x.ts',
      'docs/adr/0001-example.md',
      'temp/scratch-notes.md',
    ]),
    [],
  );
});

await test('fails on a .tmp-* entry under a covered tree (#1569)', () => {
  for (const path of [
    'src/.tmp-leftover',
    'src/modules/identity/.tmp-identity-architecture-x/probe.ts',
    'scripts/.tmp-helper.ps1',
    'test/.tmp-fixture/out.txt',
    'docs/.tmp-draft.md',
    '.tmp-root-scratch.ps1',
  ]) {
    const violations = findTmpScratchViolations([path]);
    assert.equal(violations.length, 1, `${path} was accepted`);
    assert.ok(violations[0].includes(path), violations[0]);
  }
});

await test('allows scratch under temp/ at the repository root (#1569)', () => {
  assert.deepEqual(
    findTmpScratchViolations(['temp/.tmp-leftover', 'temp/logs/run.log']),
    [],
  );
});

await test('collects candidates from a fixture tree and finds the scratch', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmp-scratch-'));
  try {
    mkdirSync(join(root, 'src', '.tmp-leftover'), { recursive: true });
    writeFileSync(join(root, 'src', '.tmp-leftover', 'probe.ts'), '');
    writeFileSync(join(root, 'src', 'ok.ts'), '');
    mkdirSync(join(root, 'temp'), { recursive: true });
    writeFileSync(join(root, '.tmp-root.ps1'), '');

    const violations = findTmpScratchViolations(collectScratchCandidates(root));
    assert.equal(violations.length, 2, violations.join('\n'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('collects no violations from a clean fixture tree', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmp-scratch-'));
  try {
    mkdirSync(join(root, 'src', 'modules'), { recursive: true });
    writeFileSync(join(root, 'src', 'ok.ts'), '');

    assert.deepEqual(
      findTmpScratchViolations(collectScratchCandidates(root)),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
