import fileSystem, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RestoreBaselineError } from './restore-baseline';
import {
  assertStableParents,
  holdParentChain,
  parentChain,
  readRestoreFence,
  readSafeBaselineFile,
  readSafeSecretFile,
  requireRestoreFenceTime,
  writeAtomicBaseline,
} from './restore-fence';
import { restoreGuardRequired } from './restore-guard';

let fsync: jest.SpyInstance;

beforeEach(() => {
  fsync = jest
    .spyOn(fileSystem, 'fsyncSync')
    .mockImplementation(() => undefined);
});

afterEach(() => {
  fsync.mockRestore();
});

function markerPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'restore-fence-')), 'fence');
}

describe('readRestoreFence', () => {
  it('reads an absent marker as no fence, which stays ordinary', () => {
    const env = { AIHUB_RESTORE_FENCE_MARKER: markerPath() };
    expect(readRestoreFence(env)).toBeUndefined();
    expect(restoreGuardRequired(env)).toBe(false);
  });

  it('reads an absent marker under a missing home directory as no fence', () => {
    const env = {
      HOME: join(mkdtempSync(join(tmpdir(), 'restore-fence-home-')), 'missing'),
    };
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
  it('fsyncs the baseline file and requests a containing-directory sync', () => {
    const root = mkdtempSync(join(tmpdir(), 'restore-baseline-sync-'));
    const path = join(root, 'baseline.json');
    const synced: string[] = [];
    fsync.mockImplementation((descriptor: number) => {
      const isDirectory = fileSystem.fstatSync(descriptor).isDirectory();
      synced.push(isDirectory ? 'directory' : 'file');
    });
    writeAtomicBaseline({ path, content: '{}\n' });
    expect(synced).toEqual(
      process.platform !== 'win32' && process.versions['bun'] === undefined
        ? ['file', 'directory']
        : ['file'],
    );
    expect(readSafeBaselineFile(path)).toBe('{}\n');
  });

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

  it('refuses when a parent changed identity between the two checks', () => {
    const root = mkdtempSync(join(tmpdir(), 'restore-baseline-swap-'));
    const nested = join(root, 'nested');
    mkdirSync(nested);
    const target = join(nested, 'baseline.json');
    const before = parentChain(target);
    // Simulate the swap: the recorded identity of the last parent is stale.
    const swapped = before.map((entry, index) =>
      index === before.length - 1 ? { ...entry, ino: entry.ino + 1n } : entry,
    );
    expect(() => assertStableParents(target, swapped)).toThrow(
      RestoreBaselineError,
    );
    expect(() => assertStableParents(target, before)).not.toThrow();
  });

  it('detects a parent swapped for a symlink through the held chain', () => {
    const supportsDescriptorRelativeAccess =
      process.platform !== 'win32' && existsSync('/proc/self/fd');
    const root = mkdtempSync(join(tmpdir(), 'restore-hold-'));
    const parent = join(root, 'parent');
    const inner = join(parent, 'inner');
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(inner, 'baseline.json'), 'held\n');
    const elsewhere = mkdtempSync(join(tmpdir(), 'restore-elsewhere-'));
    mkdirSync(join(elsewhere, 'inner'));
    writeFileSync(join(elsewhere, 'inner', 'baseline.json'), 'redirected\n');

    const held = holdParentChain(inner);
    try {
      expect(() => held.assertUnchanged()).not.toThrow();
      // Swap the whole parent for a symlink to another tree.
      renameSync(parent, `${parent}-moved`);
      symlinkSync(elsewhere, parent, 'dir');
      let failure: unknown;
      try {
        held.assertUnchanged();
      } catch (error) {
        failure = error;
      }
      expect(failure instanceof RestoreBaselineError).toBe(
        !supportsDescriptorRelativeAccess,
      );
      // The held descriptor keeps reads on the original directory after the
      // pathname swap; fallback paths stop before following the new symlink.
      const content = supportsDescriptorRelativeAccess
        ? readFileSync(held.pathFor('baseline.json'), 'utf8')
        : undefined;
      expect(content).toBe(
        supportsDescriptorRelativeAccess ? 'held\n' : undefined,
      );
    } finally {
      held.close();
    }
  });
});

describe('requireRestoreFenceTime', () => {
  it('refuses a damaged marker with no readable fence_time and says not to recreate it', () => {
    const path = markerPath();
    writeFileSync(path, 'restore_point=2026-12-20T09:00:00.000Z\n');
    const marker = readRestoreFence({ AIHUB_RESTORE_FENCE_MARKER: path });
    if (marker === undefined) throw new Error('expected a held marker');

    expect(() => requireRestoreFenceTime(marker)).toThrow(
      'the restore fence marker has no readable fence_time and is damaged; check it with restore-fence.sh status and do not remove or recreate the marker',
    );
  });
});
