import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Only the host reader may emit `unknown`: it observed production active_slot=unknown.
 * Neither CD workflow conclusions nor a preceding push identify the serving release.
 * @param {string} artifact
 * @param {string} bootstrapFlag
 * @returns {{sha: string, provenance: string} | {bootstrap: true, provenance: string}}
 */
export function resolveBaseline(artifact, bootstrapFlag) {
  const revisions = /^(unknown|[a-f0-9]{40})\n(disabled|[a-f0-9]{40})\n?$/.exec(
    artifact.replaceAll('\r\n', '\n'),
  );
  if (!revisions || revisions.slice(1).includes('0'.repeat(40))) {
    throw new Error(
      'Active release artifact must contain Production SHA or unknown, then Sandbox SHA or disabled',
    );
  }
  const [, production, sandbox] = revisions;
  if (production === 'unknown') {
    if (bootstrapFlag !== 'true') {
      throw new Error(
        'Production active revision is unknown; bootstrap requires AIHUB_API_COMPAT_BOOTSTRAP=true',
      );
    }
    return {
      bootstrap: true,
      provenance: 'baseline: bootstrap (no active Production revision)',
    };
  }
  return {
    sha: production,
    provenance: `baseline: production ${production} (sandbox ${sandbox}) from active host state`,
  };
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const [artifactPath, bootstrapFlag = '', ...extra] = process.argv.slice(2);
    if (!artifactPath || extra.length > 0) {
      throw new Error(
        'Usage: node scripts/ci/api-compatibility/resolve-baseline.mjs <active-release.txt> [bootstrap-flag]',
      );
    }
    const baseline = resolveBaseline(
      readFileSync(artifactPath, 'utf8'),
      bootstrapFlag,
    );
    const provenance = `${baseline.provenance}\n`;
    process.stdout.write(provenance);
    if (
      process.env.GITHUB_STEP_SUMMARY !== undefined &&
      process.env.GITHUB_STEP_SUMMARY !== ''
    ) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, provenance);
    }
    if (
      process.env.GITHUB_OUTPUT !== undefined &&
      process.env.GITHUB_OUTPUT !== ''
    ) {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `sha=${'sha' in baseline ? baseline.sha : ''}\nbootstrap=${'bootstrap' in baseline}\n`,
      );
    }
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
