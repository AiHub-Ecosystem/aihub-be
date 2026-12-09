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
 * are not external references. Production compose and host-ops exporters
 * are tracked by follow-ups under #2384 and are not scanned here yet.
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
  'docker-compose.yml',
  'scripts/ops/capacity-benchmark/capacity-benchmark.compose.yml',
  'scripts/ops/firewall/docker-user-guard.spec.sh',
];

export const WORKFLOW_SURFACE_DIRECTORY = '.github/workflows';

function isExemptReference(reference: string): boolean {
  return (
    reference.startsWith('${') ||
    reference.startsWith('aihub') ||
    reference.startsWith('aihub-')
  );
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
        const reference = yamlImage[1] as string;
        if (!isExemptReference(reference) && !reference.includes('@sha256:')) {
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

function workflowFiles(root: string): ImageSurfaceFile[] {
  const directory = join(root, WORKFLOW_SURFACE_DIRECTORY);
  return readdirSync(directory)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort()
    .map((name) => {
      const path = `${WORKFLOW_SURFACE_DIRECTORY}/${name}`;
      return { path, text: readFileSync(join(root, path), 'utf8') };
    });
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
  const violations = findImagePinViolations(files);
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
