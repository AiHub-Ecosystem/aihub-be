import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RestoreBaselineError } from './restore-baseline';
import {
  readRestoreFence,
  readSafeBaselineFile,
  readSafeSecretFile,
  writeAtomicBaseline,
} from './restore-fence';
import { restoreGuardRequired } from './restore-guard';

function markerPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'restore-fence-')), 'fence');
}

describe('readRestoreFence', () => {
  it('reads an absent marker as no fence, which stays ordinary', () => {
    const env = { AIHUB_RESTORE_FENCE_MARKER: markerPath() };
    expect(readRestoreFence(env)).toBeUndefined();
    expect(restoreGuardRequired(env)).toBe(false);
  });

  it('reads a held marker with its Restore point', () => {
    const path = markerPath();
    writeFileSync(path, 'restore_point=2026-12-20T09:00:00.000Z\n');
    expect(
      readRestoreFence({ AIHUB_RESTORE_FENCE_MARKER: path }),
    ).toMatchObject({ restorePoint: '2026-12-20T09:00:00.000Z' });
    expect(restoreGuardRequired({ AIHUB_RESTORE_FENCE_MARKER: path })).toBe(
      true,
    );
  });

  it('fails closed on a symlinked marker instead of reading it as absent', () => {
    const target = markerPath();
    writeFileSync(target, 'restore_point=2026-12-20T09:00:00.000Z\n');
    const link = `${target}-link`;
    symlinkSync(target, link);
    expect(() =>
      readRestoreFence({ AIHUB_RESTORE_FENCE_MARKER: link }),
    ).toThrow(RestoreBaselineError);
    expect(() =>
      restoreGuardRequired({ AIHUB_RESTORE_FENCE_MARKER: link }),
    ).toThrow(RestoreBaselineError);
  });

  it('opens the marker without following a final symlink', () => {
    const target = markerPath();
    writeFileSync(target, 'restore_point=2026-12-20T09:00:00.000Z\n');
    const link = `${target}-link`;
    symlinkSync(target, link);
    // The parent check normally refuses this first, but the descriptor open
    // itself must refuse a final symlink, so a check-then-open race cannot
    // redirect the read. Windows has no O_NOFOLLOW, so it relies on the check.
    if (process.platform === 'win32') return;
    expect(() => readSafeSecretFile(link)).toThrow(RestoreBaselineError);
    expect(() => readSafeBaselineFile(link)).toThrow(RestoreBaselineError);
  });

  it('fails closed on a directory at the marker path', () => {
    const path = markerPath();
    mkdirSync(path);
    expect(() =>
      readRestoreFence({ AIHUB_RESTORE_FENCE_MARKER: path }),
    ).toThrow(RestoreBaselineError);
  });

  it('fails closed when the marker is reached through a symlinked directory', () => {
    const real = mkdtempSync(join(tmpdir(), 'restore-fence-real-'));
    writeFileSync(
      join(real, 'fence'),
      'restore_point=2026-12-20T09:00:00.000Z\n',
    );
    const link = `${real}-link`;
    symlinkSync(real, link, 'dir');
    expect(() =>
      readRestoreFence({
        AIHUB_RESTORE_FENCE_MARKER: join(link, 'fence'),
      }),
    ).toThrow(RestoreBaselineError);
  });
});

describe('baseline path safety', () => {
  it('refuses to read or write a baseline through a symlinked directory', () => {
    const real = mkdtempSync(join(tmpdir(), 'restore-baseline-real-'));
    writeFileSync(join(real, 'baseline.json'), '{}\n');
    const link = `${real}-link`;
    symlinkSync(real, link, 'dir');
    expect(() => readSafeBaselineFile(join(link, 'baseline.json'))).toThrow(
      RestoreBaselineError,
    );
    expect(() =>
      writeAtomicBaseline({
        path: join(link, 'baseline.json'),
        content: '{}\n',
      }),
    ).toThrow(RestoreBaselineError);
  });

  it('writes an absent directory itself, refusing only a symlinked one', () => {
    const root = mkdtempSync(join(tmpdir(), 'restore-baseline-new-'));
    const path = join(root, 'nested', 'baseline.json');
    expect(writeAtomicBaseline({ path, content: '{}\n' })).toBe(path);
    expect(readSafeBaselineFile(path)).toBe('{}\n');
  });

  it('refuses a missing parent instead of trusting a path it cannot inspect', () => {
    const root = mkdtempSync(join(tmpdir(), 'restore-baseline-missing-'));
    // Only the final component may be absent: a missing parent could later be
    // recreated as a symlink, so a read refuses it rather than guessing.
    expect(() =>
      readSafeBaselineFile(join(root, 'absent-dir', 'baseline.json')),
    ).toThrow(RestoreBaselineError);
  });
});
