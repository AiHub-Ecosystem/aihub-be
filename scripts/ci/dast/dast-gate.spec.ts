import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const GATE = join(process.cwd(), 'scripts/ci/dast/dast-gate.ts');

function run(sarif: unknown, ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dast-gate-'));
  try {
    const path = join(dir, 'zap-results.sarif.json');
    writeFileSync(path, JSON.stringify(sarif));
    return spawnSync(
      process.execPath,
      ['--import', 'tsx', GATE, path, ...args],
      { encoding: 'utf8' },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('dast gate', () => {
  it('reports an empty SARIF as having no results', () => {
    const result = run({ runs: [{ results: [] }] }, '--require-results');

    expect(result.status).toBe(1);
  });

  it('accepts a SARIF with a result', () => {
    const result = run(
      {
        runs: [
          {
            results: [{ ruleId: '10001', message: { text: 'header' } }],
          },
        ],
      },
      '--require-results',
    );

    expect(result.status).toBe(0);
  });
});
