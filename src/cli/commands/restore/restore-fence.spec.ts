import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RestoreBaselineError } from './restore-baseline';
import { readRestoreFence } from './restore-fence';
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

  it('fails closed on a directory at the marker path', () => {
    const path = markerPath();
    mkdirSync(path);
    expect(() =>
      readRestoreFence({ AIHUB_RESTORE_FENCE_MARKER: path }),
    ).toThrow(RestoreBaselineError);
  });
});
