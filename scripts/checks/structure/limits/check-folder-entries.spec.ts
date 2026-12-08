import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = join(
  process.cwd(),
  'scripts',
  'checks',
  'structure',
  'limits',
  'check-folder-entries.mjs',
);

function runCheck(cwd: string, env?: Record<string, string>) {
  const result = spawnSync(process.execPath, [script], {
    cwd,
    encoding: 'utf8',
    env: env ? { ...process.env, ...env } : process.env,
  });
  return {
    status: result.status,
    output: `${String(result.stdout ?? '')}${String(result.stderr ?? '')}`,
  };
}

function entries(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `entry-${i}.mjs`);
}

// Each case builds its own tree: a scratch folder inside the real `scripts/`
// would race the other checks that scan it from parallel Jest workers.
function runOnFixture(
  dirs: Record<string, number>,
  env?: Record<string, string>,
) {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'aihub-folder-entries-'));
  try {
    for (const [dir, count] of Object.entries(dirs)) {
      mkdirSync(join(fixtureRoot, dir), { recursive: true });
      for (const name of entries(count))
        writeFileSync(join(fixtureRoot, dir, name), '');
    }
    const result = runCheck(fixtureRoot, env);
    return result;
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

describe('folder-entry ceiling check', () => {
  it.each(['scripts/cli', 'src/cli'])(
    'fails when %s gains an entry past its ceiling',
    (folder) => {
      const result = runOnFixture({ [folder]: 16 });

      expect(result.status).not.toBe(0);
      expect(result.output).toContain(
        `${folder} holds 16 direct entries against the 15-entry ceiling`,
      );
      expect(result.output).toMatch(
        /AGENTS\.md: "Keep each root at 15 direct entries or fewer"/,
      );
    },
  );

  it.each(['scripts/cli', 'src/cli'])('passes %s at the ceiling', (folder) => {
    const result = runOnFixture({ [folder]: 15 });

    expect(result.status).toBe(0);
    expect(result.output).toMatch(/Folder-entry ceiling check passed/);
  });

  it('does not fail out-of-scope folders past every ceiling (#1823)', () => {
    const result = runOnFixture({
      'src/catalog': 21,
      'src/modules/auth': 21,
    });

    expect(result.status).toBe(0);
    expect(result.output).toContain(
      'folder-entries watchlist: src/catalog holds 21 direct entries',
    );
  });

  it('fails when test/db gains an entry past its ceiling (#1829)', () => {
    const result = runOnFixture({ 'test/db': 16 });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      'test/db holds 16 direct entries against the 15-entry ceiling',
    );
  });

  it('passes test/db at the ceiling (#1829)', () => {
    const result = runOnFixture({ 'test/db': 15 });

    expect(result.status).toBe(0);
    expect(result.output).toMatch(/Folder-entry ceiling check passed/);
  });

  it('exempts fixture payloads and migration history (#1829)', () => {
    const result = runOnFixture({
      'test/fixtures/ai-writing': 63,
      'prisma/migrations': 98,
    });

    expect(result.status).toBe(0);
    expect(result.output).toMatch(/Folder-entry ceiling check passed/);
    expect(result.output).not.toMatch(/watchlist/);
  });

  it('warns without failing for a folder at 16 entries (#1731)', () => {
    const result = runOnFixture({ 'src/cli/commands': 16 });

    expect(result.status).toBe(0);
    expect(result.output).toMatch(
      /folder-entries watchlist: src\/cli\/commands holds 16 direct entries/u,
    );
    expect(result.output).toMatch(/Folder-entry ceiling check passed/);
  });

  it('stays quiet below the watchlist threshold (#1731)', () => {
    const result = runOnFixture({ 'src/cli/commands': 15 });

    expect(result.status).toBe(0);
    expect(result.output).not.toMatch(/watchlist/);
  });

  it('fails when a test/db concern subfolder gains an entry past its ceiling (#2340)', () => {
    const result = runOnFixture({ 'test/db/billing': 16 });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      'test/db/billing holds 16 direct entries against the 15-entry ceiling',
    );
  });

  it('passes a test/db concern subfolder at the ceiling (#2340)', () => {
    const result = runOnFixture({ 'test/db/billing': 15 });

    expect(result.status).toBe(0);
    expect(result.output).toMatch(/Folder-entry ceiling check passed/);
  });

  it('grandfathers a baselined test/db subfolder within its baseline (#2340)', () => {
    const result = runOnFixture(
      { 'test/db/shared': 25 },
      {
        FOLDER_ENTRIES_ALLOWLIST: JSON.stringify({
          'test/db/shared': {
            baseline: 25,
            note: '#2340 tracks the reduction',
          },
        }),
      },
    );

    expect(result.status).toBe(0);
    expect(result.output).toMatch(
      /test\/db\/shared is grandfathered at 25 direct entries/,
    );
  });

  it('fails when a baselined test/db subfolder grows past its baseline (#2340)', () => {
    const result = runOnFixture(
      { 'test/db/shared': 26 },
      {
        FOLDER_ENTRIES_ALLOWLIST: JSON.stringify({
          'test/db/shared': {
            baseline: 25,
            note: '#2340 tracks the reduction',
          },
        }),
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(
      /grandfathered at 25 \([^)]*#2340 tracks the reduction[^)]*\) and may not grow/u,
    );
  });

  it('fails when a layer folder exceeds the 20-entry ceiling', () => {
    const result = runOnFixture({ 'src/modules/example/application': 21 });

    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(
      /src\/modules\/example\/application holds 21 direct entries against the 20-entry ceiling/,
    );
    expect(result.output).toMatch(
      /AGENTS\.md: layer folders under src\/modules\/ hold 20 direct entries or fewer/,
    );
  });

  it('caps a concern subfolder of a feature layer', () => {
    const result = runOnFixture({
      'src/modules/metering/billing/infrastructure/statements': 21,
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(
      /src\/modules\/metering\/billing\/infrastructure\/statements holds 21 direct entries against the 20-entry ceiling/,
    );
  });

  it('fails when a module testing folder exceeds the 20-entry ceiling (#1821)', () => {
    const result = runOnFixture({ 'src/modules/auth/testing': 21 });

    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(
      /src\/modules\/auth\/testing holds 21 direct entries against the 20-entry ceiling/,
    );
  });

  it('passes a module testing folder at the ceiling (#1821)', () => {
    const result = runOnFixture({ 'src/modules/auth/testing': 20 });

    expect(result.status).toBe(0);
    expect(result.output).toMatch(/Folder-entry ceiling check passed/);
  });

  it('caps a concern subfolder of a module testing folder (#1821)', () => {
    const result = runOnFixture({ 'src/modules/auth/testing/http': 21 });

    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(
      /src\/modules\/auth\/testing\/http holds 21 direct entries against the 20-entry ceiling/,
    );
  });

  it('does not cap directories outside the stated scope', () => {
    const result = runOnFixture({
      'src/cli/commands': 41,
      'scripts/ci/n-minus-one': 20,
    });

    expect(result.status).toBe(0);
    expect(result.output).toMatch(/Folder-entry ceiling check passed/);
  });

  describe('allowlist', () => {
    const allowlist = JSON.stringify({
      'scripts/checks': { baseline: 62, note: '#1770 tracks the reduction' },
    });

    it('grandfathers a listed folder within its recorded baseline', () => {
      const result = runOnFixture(
        { 'scripts/checks': 62 },
        { FOLDER_ENTRIES_ALLOWLIST: allowlist },
      );

      expect(result.status).toBe(0);
      expect(result.output).toMatch(
        /scripts\/checks is grandfathered at 62 direct entries against its ceiling/,
      );
    });

    it('fails a listed folder that grows past its recorded baseline', () => {
      const result = runOnFixture(
        { 'scripts/checks': 63 },
        { FOLDER_ENTRIES_ALLOWLIST: allowlist },
      );

      expect(result.status).not.toBe(0);
      expect(result.output).toMatch(
        /grandfathered at 62 \([^)]*#1770 tracks the reduction[^)]*\) and may not grow/,
      );
    });

    it('reports a listed folder measured back within its ceiling', () => {
      const result = runOnFixture(
        { 'scripts/checks': 10 },
        { FOLDER_ENTRIES_ALLOWLIST: allowlist },
      );

      expect(result.status).toBe(0);
      expect(result.output).toMatch(
        /scripts\/checks is back within its ceiling at 10 direct entries; remove it from the allowlist/,
      );
    });

    it('carries only the test/db baselines as live allowlist entries (#2340)', () => {
      // The check runs on the real tree in CI; every baselined test/db
      // concern folder has been split by concern, so no live grandfathered
      // entries remain.
      const result = runCheck(process.cwd());

      expect(result.status).toBe(0);
      expect(result.output).not.toMatch(/test\/db\/auth is grandfathered/u);
      expect(result.output).not.toMatch(/test\/db\/identity is grandfathered/u);
      expect(result.output).not.toMatch(/test\/db\/shared is grandfathered/u);
      expect(result.output).not.toMatch(/remove it from the allowlist/);
    });
  });
});
