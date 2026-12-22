import { createHash } from 'node:crypto';
import fileSystem, {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';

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

/** One ancestor directory's filesystem identity (device and inode). */
export interface DirectoryIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * Every existing ancestor directory's identity, root first. Where a held
 * descriptor cannot be used (see `holdParentChain`), this is what brackets a
 * pathname open or rename: a parent that changes identity in between is
 * detected and refused.
 */
export function parentChain(absolute: string): readonly DirectoryIdentity[] {
  const root = parse(resolve(absolute)).root;
  const parts = resolve(absolute).slice(root.length).split(sep).slice(0, -1);
  let current = root;
  const chain: DirectoryIdentity[] = [];
  for (const part of parts) {
    current = join(current, part);
    const stats = lstatSync(current, { bigint: true });
    if (!stats.isDirectory()) {
      throw new RestoreBaselineError(
        'RESTORE_BASELINE_PATH_UNSAFE',
        'the path goes through a non-directory',
      );
    }
    chain.push({ path: current, dev: stats.dev, ino: stats.ino });
  }
  return chain;
}

/**
 * Refuses when any ancestor changed identity since `before`, which is what a
 * parent swapped for a symlink does. This is the fallback for platforms where
 * `holdParentChain` cannot resolve through a descriptor: a swap reverted
 * exactly inside the bracket is the documented remaining window there.
 */
export function assertStableParents(
  absolute: string,
  before: readonly DirectoryIdentity[],
): void {
  const after = parentChain(absolute);
  let changed = after.length !== before.length;
  // Same length, so every index exists on both sides.
  for (const [index, entry] of after.entries()) {
    const previous = before[index];
    if (
      previous === undefined ||
      entry.dev !== previous.dev ||
      entry.ino !== previous.ino
    ) {
      changed = true;
    }
  }
  if (changed) {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_PATH_UNSAFE',
      'a parent directory changed while the path was in use; refusing to guess',
    );
  }
}

// O_NOFOLLOW refuses a final-component symlink at open time, closing the gap
// between a check and the open. It is unsupported on Windows (zero), where the
// held-chain fallback's identity checks stay the best effort.
const O_NOFOLLOW =
  (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
const O_DIRECTORY =
  (constants as { readonly O_DIRECTORY?: number }).O_DIRECTORY ?? 0;
const READ_FLAGS = constants.O_RDONLY | O_NOFOLLOW;
const DIRECTORY_FLAGS = constants.O_RDONLY | O_NOFOLLOW | O_DIRECTORY;
// /proc/self/fd/<fd>/<name> resolves from the held directory inode, so on Linux
// it gives Node the descriptor-relative open and rename it does not expose.
const PROC_SELF_FD =
  process.platform !== 'win32' && existsSync('/proc/self/fd');

/**
 * One held ancestor chain. Operations resolve through it instead of the
 * pathname, so a parent renamed away and replaced by a symlink cannot redirect
 * them.
 */
export interface HeldParents {
  /** The path of `name` inside the held directory. */
  pathFor(name: string): string;
  /**
   * Refuses when the pathname no longer names the held chain. A no-op where
   * the held descriptor already guarantees it.
   */
  assertUnchanged(): void;
  close(): void;
}

export interface HoldParentsOptions {
  /** Creates missing components through the held chain, never by pathname. */
  readonly create?: boolean;
}

function unsafePath(message: string): RestoreBaselineError {
  return new RestoreBaselineError('RESTORE_BASELINE_PATH_UNSAFE', message);
}

function parentOpenError(error: unknown): RestoreBaselineError {
  if (error instanceof RestoreBaselineError) return error;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ELOOP' || code === 'ENOTDIR') {
    return unsafePath('the path goes through a symlink or a non-directory');
  }
  return unsafePath(
    'the path has a missing parent or cannot be inspected; refusing to guess',
  );
}

function openHeldDirectory(path: string): number {
  const descriptor = openSync(path, DIRECTORY_FLAGS);
  try {
    if (!fstatSync(descriptor).isDirectory()) {
      throw unsafePath('the path goes through a non-directory');
    }
    return descriptor;
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

/**
 * Opens `directory` and every ancestor, holding the final descriptor. On a
 * platform with `/proc/self/fd` each component is opened from the previous
 * held descriptor with O_NOFOLLOW, so the walk is an `openat` chain: a parent
 * swapped for a symlink at any point either fails the open or is irrelevant,
 * because later operations resolve through the descriptor, never the
 * pathname. Windows has no descriptor-relative open, so there the chain is
 * recorded by identity and re-checked around each operation: a swap is
 * detected and refused, with the syscall between the check and the operation
 * as the documented remaining window.
 */
export function holdParentChain(
  directory: string,
  options: HoldParentsOptions = {},
): HeldParents {
  const resolved = resolve(directory);
  // A swap reverted exactly inside the check-operation-check bracket is the
  // documented remaining window of this fallback.
  if (!PROC_SELF_FD) {
    if (options.create === true) {
      mkdirSync(resolved, { recursive: true, mode: 0o700 });
    }
    let chain: readonly DirectoryIdentity[];
    try {
      // The chain of a child of the directory includes the directory itself.
      chain = parentChain(join(resolved, 'held'));
    } catch (error) {
      throw parentOpenError(error);
    }
    return {
      pathFor: (name) => join(resolved, name),
      assertUnchanged: () => {
        try {
          assertStableParents(join(resolved, 'held'), chain);
        } catch (error) {
          throw parentOpenError(error);
        }
      },
      close: () => undefined,
    };
  }
  const root = parse(resolved).root;
  const parts = resolved.slice(root.length).split(sep).filter(Boolean);
  let descriptor: number;
  try {
    descriptor = openHeldDirectory(root);
  } catch (error) {
    throw parentOpenError(error);
  }
  try {
    for (const part of parts) {
      const path = join('/proc/self/fd', String(descriptor), part);
      let next: number;
      try {
        next = openHeldDirectory(path);
      } catch (error) {
        if (
          options.create !== true ||
          (error as NodeJS.ErrnoException).code !== 'ENOENT'
        ) {
          throw error;
        }
        // mkdirat through the held descriptor: a swapped pathname cannot
        // redirect the new directory, because it is created inside the
        // directory already resolved from its inode.
        mkdirSync(path, { mode: 0o700 });
        next = openHeldDirectory(path);
      }
      closeSync(descriptor);
      descriptor = next;
    }
  } catch (error) {
    closeSync(descriptor);
    throw parentOpenError(error);
  }
  const fd = descriptor;
  return {
    pathFor: (name) => join('/proc/self/fd', String(fd), name),
    assertUnchanged: () => undefined,
    close: () => closeSync(fd),
  };
}

/**
 * Opens the path once and decides on the descriptor, so the checked file is
 * exactly the one consumed: the open and the final check resolve through the
 * held parent chain, so a swapped parent can only make it fail.
 */
function readCheckedFile(
  absolute: string,
  refuse: (stats: {
    readonly isFile: () => boolean;
    readonly mode: bigint;
  }) => RestoreBaselineError | undefined,
): string {
  const held = holdParentChain(dirname(absolute));
  try {
    const target = held.pathFor(basename(absolute));
    held.assertUnchanged();
    const descriptor = openSync(target, READ_FLAGS);
    try {
      const stats = fstatSync(descriptor, { bigint: true });
      const error = refuse(stats);
      if (error !== undefined) throw error;
      // The path still names this descriptor: on the fallback a parent swap
      // before or after the open is caught here.
      held.assertUnchanged();
      const named = lstatSync(target, { bigint: true });
      if (named.dev !== stats.dev || named.ino !== stats.ino) {
        throw unsafePath(
          'the path no longer names the opened file; refusing to guess',
        );
      }
      return readFileSync(descriptor, 'utf8');
    } finally {
      closeSync(descriptor);
    }
  } finally {
    held.close();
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
  let content: string;
  try {
    parentChain(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw parentOpenError(error);
  }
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

export interface RequireHeldFenceOptions {
  /** Replaces the mismatch message for commands that take no baseline file. */
  readonly mismatchMessage?: string;
}

/**
 * Check and apply run after a restore, so they must see the fence, the
 * Restore point recorded on it, and a baseline captured for that same point.
 */
export function requireHeldFence(
  env: NodeJS.ProcessEnv,
  baselineRestorePoint: string,
  options: RequireHeldFenceOptions = {},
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
      options.mismatchMessage ??
        'the baseline Restore point does not match the restore fence',
    );
  }
  return marker;
}

/**
 * The fence's `fence_time`, which bounds which restored rows a recovery leaves
 * alone (#2439). A held fence without a readable time fails closed.
 */
export function requireRestoreFenceTime(marker: RestoreFenceMarker): Date {
  const parsed =
    marker.fenceTime === undefined ? Number.NaN : Date.parse(marker.fenceTime);
  if (!Number.isFinite(parsed)) {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_INVALID',
      'the restore fence marker has no readable fence_time and is damaged; check it with restore-fence.sh status and do not remove or recreate the marker',
    );
  }
  return new Date(parsed);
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
    return readCheckedFile(absolute, (stats) => {
      if (!stats.isFile()) {
        return new RestoreBaselineError(
          'RESTORE_BASELINE_PATH_UNSAFE',
          'the secret file is not a regular file',
        );
      }
      if (process.platform !== 'win32' && (stats.mode & 0o077n) !== 0n) {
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
 * the same directory, synced before close, then renamed over the target. Node
 * on Unix also syncs the parent directory so a successful return is durable.
 */
export function writeAtomicBaseline(input: AtomicBaselineWrite): string {
  const target = resolve(input.path);
  const directory = resolve(input.directory ?? dirname(target));
  const targetDirectory = resolve(dirname(target));
  if (
    !directory.startsWith(targetDirectory + sep) &&
    directory !== targetDirectory
  ) {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_PATH_UNSAFE',
      'the baseline directory is outside the target directory',
    );
  }
  if (
    lstatExists(target) &&
    (lstatSync(target).isSymbolicLink() || !lstatSync(target).isFile())
  ) {
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_PATH_UNSAFE',
      'the baseline target is a symlink or not a regular file',
    );
  }
  // Every operation below resolves through the held parent chain, not the
  // pathname, so a directory swapped for a symlink cannot redirect the
  // creation, the temp file or the rename.
  const held = holdParentChain(directory, { create: true });
  const name = basename(target);
  const temporary = `.${name}.${process.pid}.${createHash('sha256').update(String(Date.now())).digest('hex').slice(0, 8)}.tmp`;
  let descriptor: number | undefined;
  try {
    // Re-checked through the held chain, so a target swapped after the walk
    // above is still refused rather than renamed over.
    const existing = held.pathFor(name);
    if (
      lstatExists(existing) &&
      (lstatSync(existing).isSymbolicLink() || !lstatSync(existing).isFile())
    ) {
      throw new RestoreBaselineError(
        'RESTORE_BASELINE_PATH_UNSAFE',
        'the baseline target is a symlink or not a regular file',
      );
    }
    descriptor = openSync(
      held.pathFor(temporary),
      // O_EXCL and O_NOFOLLOW: a symlink planted at the temp name is refused.
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
      0o600,
    );
    writeFileSync(descriptor, input.content, 'utf8');
    fileSystem.fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    held.assertUnchanged();
    renameSync(held.pathFor(temporary), held.pathFor(name));
    held.assertUnchanged();
    if (process.platform !== 'win32' && process.versions['bun'] === undefined) {
      // shortcut: Bun and Windows cannot sync directory descriptors; add
      // native support if production capture moves to either runtime.
      // `/proc/self/fd/<fd>` is itself a symlink to the held directory.
      const directoryDescriptor = PROC_SELF_FD
        ? openSync(held.pathFor('.'), constants.O_RDONLY | O_DIRECTORY)
        : openHeldDirectory(held.pathFor('.'));
      try {
        fileSystem.fsyncSync(directoryDescriptor);
      } finally {
        closeSync(directoryDescriptor);
      }
      held.assertUnchanged();
    }
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Already closed by the success path.
      }
    }
    try {
      rmSync(held.pathFor(temporary), { force: true });
    } catch {
      // Nothing was created, or the directory is already gone.
    }
    if (error instanceof RestoreBaselineError) throw error;
    throw new RestoreBaselineError(
      'RESTORE_BASELINE_IO_FAILED',
      'the baseline file could not be written',
    );
  } finally {
    held.close();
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
