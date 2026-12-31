import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Rejects tag-only container image references on the repository-controlled
 * CI, DAST, test and benchmark surfaces (#2384).
 *
 * A version tag can be reassigned, so two runs of one source revision can
 * execute different service bytes. Every pinned service or helper image
 * keeps its human-readable `repo:tag` and adds `@sha256:<digest>`; this
 * check fails when a known external image reference carries no digest.
 * Locally built images (`aihub`, `aihub-*:local`) and GitHub expressions
 * are not external references. Compose `${VAR:-default}` indirection is
 * checked on its default value, so a pinned default cannot drift back to
 * a bare tag.
 */

export interface ImageSurfaceFile {
  readonly path: string;
  readonly text: string;
}

const YAML_IMAGE_RE = /^\s*-?\s*image:\s*["']?([^\s"']+)/;
const RUN_IMAGE_TOKEN_RE =
  /(?<![\w/=:'"@])(postgres|redis|alpine|node|grafana\/k6|edoburu\/pgbouncer|ghcr\.io\/[a-z0-9./-]+):([A-Za-z0-9._-]*\d[A-Za-z0-9._-]*)(@sha256:[a-f0-9]{64})?/g;

/** Surfaces scanned by `main`: workflow YAML plus the named override files. */
export const IMAGE_SURFACE_FILES: readonly string[] = [
  'docker-compose.production.yml',
  'docker-compose.yml',
  'ops/monitoring/exporters.compose.yml',
  'ops/tunnel/cloudflared.compose.yml',
  'scripts/ops/capacity-benchmark/capacity-benchmark.compose.yml',
  'scripts/ops/firewall/docker-user-guard.spec.sh',
  'scripts/ops/backups/restore-postgres-rehearsal.sh',
];

const COMPOSE_FILE = 'docker-compose.production.yml';
const REHEARSAL_SCRIPT = 'scripts/ops/backups/restore-postgres-rehearsal.sh';

export const WORKFLOW_SURFACE_DIRECTORY = '.github/workflows';
export const ACTION_SURFACE_DIRECTORY = '.github/actions';

function isExemptReference(reference: string): boolean {
  return reference.startsWith('aihub') || reference.startsWith('aihub-');
}

/** The reference a YAML `image:` value resolves to, honouring `${VAR:-default}`. */
function effectiveReference(reference: string): string | undefined {
  while (reference.startsWith('${')) {
    const fallback = /^\$\{[^{}:]+:-(.*)\}$/.exec(reference)?.[1];
    if (fallback === undefined) return undefined;
    reference = fallback;
  }
  return reference;
}

export function findImagePinViolations(
  files: readonly ImageSurfaceFile[],
): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const lines = file.text.split(/\r?\n/);
    let inDockerRun = false;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] as string;
      if (line.trim().startsWith('#')) continue;

      const yamlImage = YAML_IMAGE_RE.exec(line);
      if (yamlImage !== null) {
        const reference = effectiveReference(yamlImage[1] as string);
        if (
          reference !== undefined &&
          !isExemptReference(reference) &&
          !reference.includes('@sha256:')
        ) {
          violations.push(
            `${file.path}:${index + 1}: image '${reference}' is tag-only; pin it as ${reference}@sha256:<digest>`,
          );
        }
        continue;
      }

      const startsRun = line.includes('docker run');
      if (startsRun || inDockerRun) {
        for (const match of line.matchAll(RUN_IMAGE_TOKEN_RE)) {
          const reference = match[0];
          const tag = match[2] as string;
          if (/^\d+$/.test(tag)) continue;
          if (match[3] !== undefined) continue;
          violations.push(
            `${file.path}:${index + 1}: image '${reference}' is tag-only; pin it as ${reference}@sha256:<digest>`,
          );
        }
      }
      inDockerRun = (startsRun || inDockerRun) && line.trimEnd().endsWith('\\');
    }
  }
  return violations;
}

export function findRehearsalPostgresPinViolations(
  composeText: string,
  rehearsalText: string,
): string[] {
  const composeLines = composeText.split(/\r?\n/);
  let inPostgresService = false;
  let serviceIndent = -1;
  let composeImage: string | undefined;
  for (const line of composeLines) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (/^\s+aihub-postgres:\s*$/.test(line)) {
      inPostgresService = true;
      serviceIndent = indent;
      continue;
    }
    if (inPostgresService && indent <= serviceIndent) {
      inPostgresService = false;
    }
    if (inPostgresService) {
      const match = YAML_IMAGE_RE.exec(line);
      if (match !== null) {
        composeImage = match[1];
        break;
      }
    }
  }

  const violations: string[] = [];
  if (composeImage === undefined || !composeImage.includes('@sha256:')) {
    violations.push(
      `${COMPOSE_FILE}: aihub-postgres image must be pinned by @sha256:<digest>`,
    );
  }

  const rehearsalAssignments = rehearsalText
    .split(/\r?\n/)
    .filter(
      (line) =>
        !line.trim().startsWith('#') &&
        /^\s*(?:readonly\s+)?POSTGRES_IMAGE=/.test(line),
    );
  if (rehearsalAssignments.length !== 1) {
    violations.push(
      `${REHEARSAL_SCRIPT}: expected exactly one POSTGRES_IMAGE assignment, found ${rehearsalAssignments.length}`,
    );
    return violations;
  }
  const assignment = rehearsalAssignments[0] as string;
  const match = /^\s*readonly\s+POSTGRES_IMAGE=([^\s]+)\s*$/.exec(assignment);
  if (match === null || (match[1] as string).includes('${')) {
    violations.push(
      `${REHEARSAL_SCRIPT}: POSTGRES_IMAGE must be a fixed readonly literal with no environment override`,
    );
    return violations;
  }
  const rehearsalImage = match[1] as string;
  if (composeImage !== undefined && rehearsalImage !== composeImage) {
    violations.push(
      `${REHEARSAL_SCRIPT}: POSTGRES_IMAGE '${rehearsalImage}' does not match ${COMPOSE_FILE} aihub-postgres image '${composeImage}'`,
    );
  }
  return violations;
}

function yamlFiles(root: string, directoryPath: string): ImageSurfaceFile[] {
  const directory = join(root, directoryPath);
  const files: ImageSurfaceFile[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = `${directoryPath}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...yamlFiles(root, path));
    } else if (entry.name.endsWith('.yml') || entry.name.endsWith('.yaml')) {
      files.push({ path, text: readFileSync(join(root, path), 'utf8') });
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function workflowFiles(root: string): ImageSurfaceFile[] {
  return [
    ...yamlFiles(root, WORKFLOW_SURFACE_DIRECTORY),
    ...yamlFiles(root, ACTION_SURFACE_DIRECTORY),
  ];
}

function main(): void {
  const root = process.argv[2] ?? '.';
  const files: ImageSurfaceFile[] = [
    ...workflowFiles(root),
    ...IMAGE_SURFACE_FILES.map((path) => ({
      path,
      text: readFileSync(join(root, path), 'utf8'),
    })),
  ];
  const violations = [
    ...findImagePinViolations(files),
    ...findRehearsalPostgresPinViolations(
      readFileSync(join(root, COMPOSE_FILE), 'utf8'),
      readFileSync(join(root, REHEARSAL_SCRIPT), 'utf8'),
    ),
  ];
  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(`image-digests: ${violation}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(
    'image-digests: OK — all scanned image references are digest-pinned',
  );
}

if (process.argv[1]?.endsWith('check-image-digests.ts') === true) {
  main();
}
