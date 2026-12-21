import { createHash } from 'node:crypto';
import {
  constants,
  type Stats,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

import { RestoreBaselineError } from './restore-baseline';

/**
 * The restore fence marker (#2436, shared with `restore-fence.sh`): a
 * `key=value` file in the deployment directory. `restore:evidence` reads it
 * the way the shell script writes it, so both agree on the Restore point.
 */
export const RESTORE_FENCE_MARKER_NAME = '.aihub-restore-fence';

export interface RestoreFenceMarker {
  readonly path: string;
  readonly restorePoint: string | undefined;
  readonly fenceTime: string | undefined;
}

function fencePath(env: NodeJS.ProcessEnv): string {
  const configured = env['AIHUB_RESTORE_FENCE_MARKER']?.trim() ?? '';
  if (configured !== '') return configured;
  const appDir = env['APP_DIR']?.trim() ?? '';
  if (appDir !== '') return join(appDir, RESTORE_FENCE_MARKER_NAME);
  return join(
    env['HOME'] ?? env['USERPROFILE'] ?? '',
    RESTORE_FENCE_MARKER_NAME,
  );
}

function markerValue(content: string, key: string): string | undefined {
  const line = content
    .split(/\r?\n/)
    .find((entry) => entry.startsWith(`${key}=`));
  const value = line?.slice(key.length + 1).trim();
  return value === undefined || value === '' ? undefined : value;
}

/**
 * Refuses a path that reaches its target through a symlink or a non-directory
 * component: a marker or baseline redirected elsewhere is not the file the
 * operator named. Only the final component may be absent, which the caller
 * then treats as its own ordinary case; a missing parent is refused, because a
 * later step could recreate it as a symlink.
 */
function assertNoSymlinkedParent(absolute: string): void {
  const parts = resolve(absolute).split(sep);
  let current = parts[0] === '' ? sep : (parts[0] ?? sep);
  const rest = parts.slice(1);
  for (const [index, part] of rest.entries()) {
    current = join(current, part);
    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === 'ENOENT' &&
        index === rest.length - 1
      ) {
        return;
      }
      throw new RestoreBaselineError(
        'RESTORE_BASELINE_PATH_UNSAFE',
        'the path has a missing parent or cannot be inspected; refusing to guess',
      );
    }
    if (stats.isSymbolicLink()) {
      throw new RestoreBaselineError(
        'RESTORE_BASELINE_PATH_UNSAFE',
        'the path goes through a symlink',
      );
    }
    if (index < rest.length - 1 && !stats.isDirectory()) {
      throw new RestoreBaselineError(
        'RESTORE_BASELINE_PATH_UNSAFE',
        'the path goes through a non-directory',
      );
    }
  }
}

// O_NOFOLLOW refuses a final-component symlink at open time, closing the gap
// between the check above and the open. It is unsupported on Windows (zero),
// where the lstat check stays the best effort; the one-off container is Linux.
const O_NOFOLLOW =
  (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
const READ_FLAGS = constants.O_RDONLY | O_NOFOLLOW;

/**
 * Opens the path once and decides on the descriptor, so the checked file is
 * exactly the one consumed: a swap after the parent check can only make the
 * open fail, never redirect it.
 */
function readCheckedFile(
  absolute: string,
  refuse: (stats: Stats) => RestoreBaselineError | undefined,
): string {
  const descriptor = openSync(absolute, READ_FLAGS);
  try {
    const stats = fstatSync(descriptor);
    const error = refuse(stats);
    if (error !== undefined) throw error;
    return readFileSync(descriptor, 'utf8');
  } finally {
    closeSync(descriptor);
  }
}

/**
 * The held fence, or undefined when none is. A marker that exists but cannot
 * be read is not absent: it throws, so a guarded write fails closed instead of
 * running while a restore marker it could not read is in place. No marker at
 * all is the ordinary case and stays `undefined`.
 */
export function readRestoreFence(
  env: NodeJS.ProcessEnv = process.env,
): RestoreFenceMarker | undefined {
  const path = fencePath(env);
  if (path === '') return undefined;
  assertNoSymlinkedParent(path);
  let content: string;
  try {
    // A symlink or a directory at the marker path is not absent: it is a
    // marker that cannot be trusted, so it fails closed.
    content = readCheckedFile(path, (stats) =>
      stats.isFile()
        ? undefined
        : new RestoreBaselineError(
            'RESTORE_BASELINE_PATH_UNSAFE',
            'the restore fence marker is a symlink or not a regular file; refusing to guess',
          ),
    );
  } catch (error) {
    if (error instanceof RestoreBaselineError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_IO_FAILED',
      'the restore fence marker exists but cannot be read; refusing to guess',
    );
  }
  return {
    path,
    restorePoint: markerValue(content, 'restore_point'),
    fenceTime: markerValue(content, 'fence_time'),
  };
}

/**
 * Check and apply run after a restore, so they must see the fence, the
 * Restore point recorded on it, and a baseline captured for that same point.
 */
export function requireHeldFence(
  env: NodeJS.ProcessEnv,
  baselineRestorePoint: string,
): RestoreFenceMarker {
  const marker = readRestoreFence(env);
  if (marker === undefined) {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_PATH_UNSAFE',
      'the restore fence does not hold; run restore-fence.sh fence first',
    );
  }
  if (marker.restorePoint === undefined) {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_INVALID',
      'the restore fence has no Restore point; record it with restore-fence.sh record --restore-point',
    );
  }
  if (Date.parse(marker.restorePoint) !== Date.parse(baselineRestorePoint)) {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_INVALID',
      'the baseline Restore point does not match the restore fence',
    );
  }
  return marker;
}

/**
 * One file read refused when any component on the way to it is a symlink or
 * the file is not a regular one: a baseline path must not be redirected.
 */
export function readSafeBaselineFile(path: string): string {
  if (path.trim() === '') {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_PATH_UNSAFE',
      '--baseline is required',
    );
  }
  const absolute = resolve(path);
  try {
    assertNoSymlinkedParent(absolute);
    return readCheckedFile(absolute, (stats) =>
      stats.isFile()
        ? undefined
        : new RestoreBaselineError(
            'RESTORE_BASELINE_PATH_UNSAFE',
            'the baseline path is not a regular file',
          ),
    );
  } catch (error) {
    if (error instanceof RestoreBaselineError) throw error;
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_IO_FAILED',
      'the baseline file could not be read',
    );
  }
}

/**
 * Reads a secret-bearing operator file (the scratch connection URL) from a
 * regular file reached without symlinks, refusing a group/world-readable one:
 * the value is never printed, only used.
 */
export function readSafeSecretFile(path: string): string {
  if (path.trim() === '') {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_PATH_UNSAFE',
      'the secret file path is required',
    );
  }
  const absolute = resolve(path);
  try {
    assertNoSymlinkedParent(absolute);
    return readCheckedFile(absolute, (stats) => {
      if (!stats.isFile()) {
        return new RestoreBaselineError(
          'RESTORE_BASELINE_PATH_UNSAFE',
          'the secret file is not a regular file',
        );
      }
      if (process.platform !== 'win32' && (stats.mode & 0o077) !== 0) {
        return new RestoreBaselineError(
          'RESTORE_BASELINE_PATH_UNSAFE',
          'the secret file is readable by group or others; use mode 0600',
        );
      }
      return undefined;
    });
  } catch (error) {
    if (error instanceof RestoreBaselineError) throw error;
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_IO_FAILED',
      // The path is not the secret; the file's contents never appear.
      `the secret file could not be read: ${absolute}`,
    );
  }
}

export interface AtomicBaselineWrite {
  readonly path: string;
  readonly content: string;
  /** Directory override for specs; production writes beside the target. */
  readonly directory?: string;
}

/**
 * Writes the baseline atomically and privately: a mode-0600 temporary file in
 * the same directory, flushed, then renamed over the target. A reader never
 * sees a partial file, and a crash leaves either the old file or the new one.
 */
export function writeAtomicBaseline(input: AtomicBaselineWrite): string {
  const target = resolve(input.path);
  const directory = input.directory ?? dirname(target);
  assertNoSymlinkedParent(directory);
  if (
    lstatExists(target) &&
    (lstatSync(target).isSymbolicLink() || !lstatSync(target).isFile())
  ) {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_PATH_UNSAFE',
      'the baseline target is a symlink or not a regular file',
    );
  }
  if (
    !resolve(directory).startsWith(resolve(dirname(target)) + sep) &&
    resolve(directory) !== resolve(dirname(target))
  ) {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_PATH_UNSAFE',
      'the baseline directory is outside the target directory',
    );
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // A parent created above could race with a symlink swap: verify the whole
  // path again now that every component exists, before anything is opened.
  assertNoSymlinkedParent(target);
  const name = target.split(sep).pop() ?? 'baseline.json';
  const temporary = join(
    directory,
    `.${name}.${process.pid}.${createHash('sha256').update(String(Date.now())).digest('hex').slice(0, 8)}.tmp`,
  );
  const descriptor = openSync(
    temporary,
    // O_NOFOLLOW: a symlink planted at the temp name is refused, never followed.
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(descriptor, input.content, 'utf8');
    closeSync(descriptor);
    // Re-check immediately before the rename: the directory could have been
    // swapped while the content was written.
    assertNoSymlinkedParent(target);
    renameSync(temporary, target);
  } catch (error) {
    try {
      closeSync(descriptor);
    } catch {
      // Already closed by the success path.
    }
    rmSync(temporary, { force: true });
    if (error instanceof RestoreBaselineError) throw error;
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_IO_FAILED',
      'the baseline file could not be written',
    );
  }
  return target;
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
