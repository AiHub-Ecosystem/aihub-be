import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { BATCHED_GATES, HEAVY_GATES, runBatch } =
  /** @type {typeof import('./check-batch.cjs')} */ (
    require('./check-batch.cjs')
  );

/**
 * #813: `bun run check:changed` runs the gates the changed files can break.
 *
 * The full loop costs about 200s and its unit lane alone costs 115s across 327
 * spec files, of which a one-file edit needs a handful. This reads the changed
 * set from git, maps each changed path to the gates it can break, and runs
 * what survives the mapping.
 *
 * Two rules keep the result worth trusting:
 *
 * - It never reports success having decided nothing. An unresolvable git state
 *   or a path no rule classifies runs the full `bun run verify` loop, because a
 *   fast green that is really a skipped gate is worse than a slow one.
 * - Every gate in `bun run verify` has a command here and a tested path mapping,
 *   asserted by `check-changed.spec.mjs`. Adding a gate to `verify` without
 *   classifying it fails that spec, so the map cannot rot into a silent skip.
 */

const TS_GATES = [
  'arch-check',
  'build',
  'check:app-errors',
  'check:build-output',
  'check:data-ownership',
  'check:deprecation',
  'check:duplication',
  'check:file-size',
  'check:imports',
  'check:imports:dist',
  'check:log-redaction',
  'check:tmp-scratch',
  'knip',
  'lint',
  'test:related',
  'type-check',
];

/**
 * #1634: spec and test TypeScript files cannot break the production-only
 * gates, so a test-only diff runs this reduced set. Boundary or contract rules
 * a test path violates are still caught by the full `bun run verify` loop CI
 * runs on push.
 */
const TS_TEST_GATES = [
  'check:duplication',
  'lint',
  'test:related',
  'type-check',
];

const AVATAR_UPLOAD_LIMIT_FRAGMENT =
  'ops/nginx/s3-wispace-avatar-upload-limit.conf';

/**
 * Whether a path is test-only: a spec or test file by suffix, or anything
 * under the `test/` root (including fixtures and shell specs).
 * @param {string} path
 */
function isTestPath(path) {
  return (
    path.startsWith('test/') ||
    path.endsWith('.spec.ts') ||
    path.endsWith('.test.ts')
  );
}

/**
 * Gate -> the command that runs it. `test:related` uses Bun's changed-file graph.
 */
/** @type {Readonly<Record<string, string>>} */
export const GATE_COMMANDS = {
  'arch-check': 'arch-check',
  build: 'build',
  'coverage:unit': 'coverage:unit',
  'check:data-dictionary': 'check:data-dictionary',
  'check:app-errors': 'check:app-errors',
  'check:build-output': 'check:build-output',
  'check:bun-toolchain': 'check:bun-toolchain',
  'test:bun-toolchain': 'test:bun-toolchain',
  'check:deprecation': 'check:deprecation',
  'check:duplication': 'check:duplication',
  'check:domain-globals': 'check:domain-globals',
  'check:file-size': 'check:file-size',
  'check:imports': 'check:imports',
  'check:imports:dist': 'check:imports:dist',
  'check:migrations': 'check:migrations',
  'check:nginx-headers': 'check:nginx-headers',
  'check:folder-entries': 'check:folder-entries',
  'check:image-digests': 'check:image-digests',
  'check:compose': 'check:compose',
  'check:tenant-global': 'check:tenant-global',
  'check:data-ownership': 'check:data-ownership',
  'check:migration-exemptions': 'check:migration-exemptions',
  'format:check': 'format:check',
  knip: 'knip',
  lint: 'lint',
  test: 'test',
  'test:capacity-benchmark': 'test:capacity-benchmark',
  'test:provider-contract-refresh': 'test:provider-contract-refresh',
  'test:check-changed': 'test:check-changed',
  'test:secret-scan': 'test:secret-scan',
  'test:affected-jobs': 'test:affected-jobs',
  'test:check-app-errors': 'test:check-app-errors',
  'test:commit-message': 'test:commit-message',
  'test:format-check': 'test:format-check',
  'check:doc-drift': 'check:doc-drift',
  'test:doc-drift': 'test:doc-drift',
  'test:commit-messages': 'test:commit-messages',
  'test:generated-drift': 'test:generated-drift',
  'check:declaration-registry': 'check:declaration-registry',
  'check:log-redaction': 'check:log-redaction',
  'test:log-redaction': 'test:log-redaction',
  'check:tmp-scratch': 'check:tmp-scratch',
  'test:tmp-scratch': 'test:tmp-scratch',
  'check:marker-ledger': 'check:marker-ledger',
  'test:marker-ledger': 'test:marker-ledger',
  'test:issue-triage': 'test:issue-triage',
  'test:duplication-register': 'test:duplication-register',
  'test:duplication': 'test:duplication',
  'test:jest-specs': 'test:jest-specs',
  'test:lint-staged': 'test:lint-staged',
  'test:check-staged': 'test:check-staged',
  'test:monitoring-config': 'test:monitoring-config',
  'test:api-compatibility': 'test:api-compatibility',
  'test:shell-specs': 'test:shell-specs',
  'test:related': 'test:related',
  'type-check': 'type-check',
  'type-check:scripts': 'type-check:scripts',
  'validate:openapi': 'validate:openapi',
};

/** The one gate that takes the changed spec files as arguments (#1631). */
const JEST_SPECS_GATE = 'test:jest-specs';

/**
 * The gate that runs the co-located shell suites for changed wrappers under
 * `scripts/ops/` (#1460). It takes the selected `*.spec.sh` paths, like the
 * Jest gate takes spec paths.
 */
const SHELL_SPECS_GATE = 'test:shell-specs';

/** Independent gates that `check:changed` may run together. */
const BATCHABLE = new Set(BATCHED_GATES);

/**
 * Gates that take minutes, cheapest first. They run after every other selected
 * gate, so a type or lint error is reported before the unit lane, not after it.
 */
const SLOW_GATES = [JEST_SPECS_GATE, 'test:related', 'test', 'coverage:unit'];

/** Extensions jest can trace a dependency edge back from. */
const CODE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/** A hand-written declaration, one half of the pair #1787 keeps in agreement. */
const DECLARATION_FILE = /\.d\.(?:cts|mts)$/;
const DOC_DRIFT_INPUT =
  /^(?:docs\/(?:adr|operations)\/|(?:scripts|ops|src)\/|AGENTS\.md$|\.claude\/(?:agents|rules)\/.*\.md$|\.coderabbit\.yaml$)/;
const CODERABBIT_CONFIG_INPUT =
  /^(?:AGENTS\.md|\.claude\/(?:agents|rules)\/.*\.md|\.coderabbit\.yaml)$/;

/**
 * The trees the folder-entry ceilings measure (#1347): everything under
 * src/modules/, the Operator CLI root, the six scripts roots, and test/.
 */
const FOLDER_ENTRIES_INPUT =
  /^(?:src\/(?:modules|cli)\/|scripts\/(?:ci|cli|generate|checks|ops|runtime)\/|test\/)/;

/** The files `tsconfig.scripts.json` checks. */
const SCRIPT_JAVASCRIPT = /^scripts\/.*\.(?:mjs|cjs|js)$/;

/** @param {string} dir @returns {string[]} */
function listDirEntries(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The `*.spec.sh` suites for changed wrappers and host config. Co-located suites
 * are selected per directory; cross-cutting suites under `test/` cover host
 * files and wrappers whose suites live outside `scripts/ops/`.
 *
 * @param {readonly string[]} files changed wrapper or host-config paths
 * @param {(dir: string) => readonly string[]} [listDir]
 * @returns {string[]}
 */
export function selectShellSpecs(files, listDir = listDirEntries) {
  /** @type {Set<string>} */
  const specs = new Set();
  for (const file of files) {
    if (file.startsWith('scripts/ops/blue-green/') && file.endsWith('.sh')) {
      for (const dir of ['test/ops/blue-green', 'test/ops/blue-green/route']) {
        for (const entry of listDir(dir)) {
          if (entry.startsWith('blue-green-') && entry.endsWith('.spec.sh')) {
            specs.add(`${dir}/${entry}`);
          }
        }
      }
    } else if (file === 'scripts/ops/logs/request-log-lookup.sh') {
      for (const entry of listDir('test/cli')) {
        if (entry === 'request-log-lookup.spec.sh') {
          specs.add(`test/cli/${entry}`);
        }
      }
    } else if (file === 'scripts/ops/logs/prune-deploy-log-snapshots.sh') {
      for (const entry of listDir('test/cli')) {
        if (entry === 'prune-deploy-log-snapshots.spec.sh') {
          specs.add(`test/cli/${entry}`);
        }
      }
    } else if (
      file === 'ops/nginx/aihub-nginx-apply' ||
      file.startsWith('ops/logs/')
    ) {
      for (const entry of listDir('test/ops/probes')) {
        if (entry === 'app-log-sink-config.spec.sh') {
          specs.add(`test/ops/probes/${entry}`);
        }
      }
    } else if (file === AVATAR_UPLOAD_LIMIT_FRAGMENT) {
      // #2008: the operator-installed S3 ingress fragment proves itself against
      // the real file, so a change to it runs that proof.
      specs.add('test/ops/avatar-upload-limit.spec.sh');
    } else {
      const dir = file.slice(0, file.lastIndexOf('/'));
      for (const entry of listDir(dir)) {
        if (entry.endsWith('.spec.sh')) specs.add(`${dir}/${entry}`);
      }
    }
  }
  return sorted(specs);
}

/** @param {string} p */
function norm(p) {
  return String(p).replace(/\\/g, '/');
}

/**
 * The gates one changed path can break, or `undefined` when no rule claims it.
 * An unclassified path is not a quiet skip: the caller runs the full loop.
 */
/** @param {string} p @returns {string[] | undefined} */
function classifyPathGates(p) {
  const path = norm(p);
  /** @type {Set<string>} */
  const gates = new Set();

  // #1634: every test path, including non-TypeScript fixtures and shell specs
  // under `test/`, gets the same reduced set. This runs before the tool-specific
  // branches so `check-app-errors.spec.ts` is not mistaken for the tool it tests.
  if (isTestPath(path)) {
    if (path.endsWith('.spec.ts')) gates.add(JEST_SPECS_GATE);
    for (const gate of TS_TEST_GATES) gates.add(gate);
    return sorted(gates);
  }

  if (CODERABBIT_CONFIG_INPUT.test(path)) {
    return ['check:doc-drift', 'format:check', 'test:doc-drift'];
  }
  if (path === 'openapi.json' || /^openapi\/v\d+\.json$/.test(path)) {
    return ['lint', 'validate:openapi'];
  }

  // #1460: these configure the gates themselves, so a change selects the gate
  // whose behaviour the file controls instead of falling through.
  if (path === 'package.json') {
    // knip reads the entry and script configuration; `test:check-changed`
    // parses `scripts.verify` and asserts the gate map against it.
    // `packageManager` is one side of the Bun toolchain pin (#2122).
    return [
      'check:bun-toolchain',
      'check:duplication',
      'knip',
      'test:check-changed',
      'test:duplication',
    ];
  }
  if (path === '.jscpd.json' || path === 'bun.lock') {
    return ['check:duplication', 'test:duplication'];
  }
  if (path === 'tsconfig.json') {
    return ['type-check'];
  }
  if (path === 'tsconfig.scripts.json') {
    return ['type-check:scripts'];
  }
  if (path === 'knip.json') {
    // The declaration registry pairs every hand-written `.d.*` file with its
    // knip entry, so the config change that can break that pairing selects it
    // (#1787).
    return ['check:declaration-registry', 'knip'];
  }
  // #1787: a declaration is one half of the pair the registry checks, so adding,
  // renaming or deleting one must fail with the change that broke it rather than
  // only on the next full knip run.
  if (DECLARATION_FILE.test(path)) {
    return ['check:declaration-registry', 'type-check'];
  }
  if (path === 'biome.json') {
    return ['lint'];
  }
  // #1768: `check-architecture.mjs` runs dependency-cruiser through its cache
  // helper, so a rules change must select the architecture gate; without this
  // branch a `.cjs` change selects only the generic code gates.
  if (path === '.dependency-cruiser.cjs') {
    return ['arch-check'];
  }
  // #1539: editing the architecture checker must run `arch-check` directly
  // rather than relying on test:related, which has no static import edge.
  if (
    path.includes('check-architecture') ||
    path === 'scripts/checks/architecture/dependency-cruiser-cache.cjs'
  ) {
    return ['arch-check', 'lint'];
  }
  if (
    path === 'scripts/generate/coderabbit-config.mjs' ||
    path === 'scripts/generate/generate-coderabbit-config.ts'
  ) {
    return [...TS_GATES, 'test:doc-drift', 'type-check:scripts'];
  }
  if (path === '.oxlintrc.json') {
    return ['lint'];
  }
  // `nest build` compiles through both of these.
  if (path === 'nest-cli.json' || path === 'tsconfig.build.json') {
    return ['build'];
  }
  // squawk lints the migration SQL that `check:migrations` runs. The exemption
  // list in this same file is what #1810 keeps inside the historical baseline,
  // so a change to it selects both:
  if (path === '.squawk.toml') {
    return ['check:migrations', 'check:migration-exemptions'];
  }
  if (path === '.prettierrc' || path === '.prettierignore') {
    return ['format:check'];
  }
  if (path === '.lintstagedrc') {
    return ['test:lint-staged'];
  }
  // #1767: each husky hook selects the gate that asserts its content. The
  // pre-commit hook's content is pinned by the lint-staged suite; the
  // commit-msg hook delegates to the commit-message rule, whose spec runs
  // through `test:commit-message`.
  if (path === '.husky/pre-commit') {
    return ['test:check-staged', 'test:lint-staged'];
  }
  if (path === '.husky/commit-msg') {
    return ['test:commit-message'];
  }
  // #1767: provisioning is a deploy action, so no local gate reads a Vault
  // policy or template. Recorded as an explicit no-gate answer so a mixed
  // diff does not force the full loop.
  if (path === 'ops/vault/templates/pgbouncer.ini.ctmpl') {
    // #1868: CI renders its PgBouncer config from this template, and the unit
    // lane's renderer spec pins the parts CI depends on, so a template-only
    // diff runs that spec instead of only the documentation gate.
    return ['test'];
  }
  if (
    /^ops\/vault\/(?:agent|policies)\/.*\.hcl$/.test(path) ||
    /^ops\/vault\/templates\/.*\.ctmpl$/.test(path)
  ) {
    return [];
  }
  // #1767: the whole checker directory selects the suite that exercises it.
  // This must precede the accepted-breaking-changes branch below, which is the
  // narrower claim on one file in the same directory.
  if (path.startsWith('scripts/ci/api-compatibility/')) {
    return ['lint', 'test:api-compatibility'];
  }
  if (path === '.swcrc') {
    return ['build'];
  }

  if (/(^|\/)jest\.config[^/]*\.(?:cjs|js|ts)$/.test(path)) {
    return ['coverage:unit', 'lint'];
  }

  // #1460 kept a narrower claim on the accepted-breaks list; #1767 widened it
  // to the whole directory above, which returns the same gates, so the
  // narrower branch is gone rather than left unreachable.

  if (path.includes('check-app-errors')) {
    return ['check:app-errors', 'lint', 'test:check-app-errors'];
  }

  // Contract schemas also define the published surface, so a change there needs
  // the OpenAPI assertion on top of the gate set every source file gets. This
  // adds to that set rather than claiming the path on its own: a contract that
  // stops compiling, or that breaks the spec importing it, is not an OpenAPI
  // problem and `validate:openapi` would report it green.
  if (path.endsWith('.ts')) {
    for (const gate of TS_GATES) gates.add(gate);
    if (/(^|\/)domain\//.test(path)) gates.add('check:domain-globals');
    gates.add('check:tenant-global');
    if (/(^|\/)src\/contracts\//.test(path)) gates.add('validate:openapi');
    return sorted(gates);
  }

  // A schema change regenerates the client, so every spec that touches the
  // database can break: the related-spec narrowing does not apply here.
  if (
    /(^|\/)prisma(\/|$)/.test(path) ||
    path.endsWith('.prisma') ||
    path.endsWith('.sql') ||
    /migration/i.test(path)
  ) {
    return [
      'build',
      'check:build-output',
      'check:data-dictionary',
      'check:imports:dist',
      'check:migrations',
      'knip',
      'lint',
      'test',
      'type-check',
    ];
  }

  // The alert rules are asserted by the monitoring-config suite in CI, so a
  // rules file whose expression no longer parses fails here too (#1460).
  if (path.startsWith('ops/monitoring/') && path.endsWith('.yml')) {
    return ['check:image-digests', 'format:check', 'test:monitoring-config'];
  }

  // A workflow edit can break the scan range selection, so the job that reads
  // ci.yml is asserted by its own suite. This precedes the generic YAML rule
  // below, which would otherwise stop at `format:check`. #1786: the workflow
  // also runs the hook and drift suites and the commit-message range check,
  // so their specs run too. #1789: the workflow wires the generated-artifact
  // drift check, so its spec runs as well.
  if (path === '.github/workflows/ci.yml') {
    return [
      'check:bun-toolchain',
      'check:image-digests',
      'format:check',
      'test:commit-message',
      'test:commit-messages',
      'test:doc-drift',
      'test:duplication',
      'test:generated-drift',
      'test:duplication-register',
      'test:issue-triage',
      'test:lint-staged',
      'test:check-staged',
      'test:secret-scan',
    ];
  }
  // #2122: the pin check reads every workflow and composite action.
  if (/^\.github\/(?:workflows|actions)\/.+\.ya?ml$/.test(path)) {
    return ['check:bun-toolchain', 'check:image-digests', 'format:check'];
  }
  // #1766: a compose change selects the validators CI runs over the rendered
  // production config, instead of falling through to the generic YAML rule or
  // the full loop. Both compose files map here: production is what the
  // validators read, and a dev-compose change rides along because the two
  // files drift together.
  if (
    path === 'docker-compose.production.yml' ||
    path === 'docker-compose.yml'
  ) {
    return ['check:compose', 'check:image-digests', 'format:check'];
  }
  // #2122: the root Dockerfile acquires Bun. The unit lane stays selected
  // because specs read this file too.
  if (path === 'Dockerfile') {
    return ['check:bun-toolchain', 'test'];
  }
  // #1766: an image change has no local gate. The gate CI runs — build the
  // production image, check the shipped paths, boot it and wait for health —
  // needs a docker daemon and a multi-minute production build, which proves
  // unrunnable on the dev hosts this repo is edited on. Recorded as an
  // explicit no-gate answer the way the firewall guard is, instead of being
  // selected and left to fail everywhere: the full loop still answers for
  // these files, and the documentation drift gate still covers path
  // references to them. #1482 strengthens what the boot check asserts, and
  // that stays a CI-only assertion too.
  if (
    /^ops\/.+\.Dockerfile$/.test(path) ||
    path === 'scripts/ci/image/image-boot-check.sh'
  ) {
    return [];
  }

  if (/\.(?:md|ya?ml)$/.test(path)) {
    return ['format:check'];
  }

  // A Node-only suite: neither the Bun lane nor Jest matches `.spec.mjs`.
  if (path.startsWith('scripts/generate/provider-contract-refresh/')) {
    return ['lint', 'test:provider-contract-refresh', 'test:related'];
  }

  if (/(^|\/)scripts\/ops\/capacity-benchmark\//.test(path)) {
    return ['check:image-digests', 'lint', 'test:capacity-benchmark'];
  }

  if (/(^|\/)scripts\/ops\/monitoring\/check-monitoring-config\./.test(path)) {
    return ['lint', 'test:monitoring-config'];
  }

  if (path === 'ops/nginx/aihub-nginx-apply' || path.startsWith('ops/logs/')) {
    return ['test:shell-specs'];
  }

  // #1460: recorded no-gate answers, not silent fall-throughs. The firewall
  // guard's suite needs a Linux network namespace and runs only in CI; the
  // speaking wrapper has no suite yet (#1765). The documentation drift gate still
  // covers path references to them. These must precede the general `scripts/ops`
  // wrapper rule below.
  if (/^(?:scripts\/ops\/(?:firewall|speaking)\/)/.test(path)) {
    return [];
  }

  // #1460: a wrapper change selects the co-located stub suites CI runs for
  // its directory, instead of reaching the gate map with no answer.
  if (path.startsWith('scripts/ops/') && path.endsWith('.sh')) {
    return ['lint', 'test:shell-specs'];
  }

  // #1460: the gate that reads the CodeQL triage state is the SAST
  // `codeql-gate`, which needs the CodeQL scan artifacts and runs only in CI;
  // no local gate can break from these files.
  if (path.startsWith('.github/codeql/') && !/\.ya?ml$/.test(path)) {
    return [];
  }

  if (path.includes('check-bun-toolchain')) {
    return ['check:bun-toolchain', 'lint', 'test:bun-toolchain'];
  }
  if (path.includes('check-changed')) {
    return ['lint', 'test:check-changed'];
  }
  if (path.includes('run-bun-test')) {
    return ['lint', 'test:check-changed'];
  }
  if (path.includes('issue-triage')) {
    return ['lint', 'test:issue-triage'];
  }
  if (path.includes('duplication-register')) {
    return ['lint', 'test:duplication-register'];
  }
  if (path.includes('check-duplication')) {
    return ['lint', 'test:duplication'];
  }
  if (path.includes('check-doc-drift')) {
    return ['check:doc-drift', 'lint', 'test:doc-drift'];
  }
  // #1788: the gate and its spec select each other, the way the doc-drift
  // pair does, so weakening the gate cannot produce a green run.
  if (path.includes('check-log-redaction')) {
    return ['check:log-redaction', 'lint', 'test:log-redaction'];
  }
  // #1569: the scratch check and its spec select each other, the way the
  // doc-drift and log-redaction pairs do.
  if (path.includes('check-tmp-scratch')) {
    return ['check:tmp-scratch', 'lint', 'test:tmp-scratch'];
  }
  // #2429: the marker ledger and its gate select each other, like the pairs
  // above, so weakening either cannot produce a green run.
  if (path.includes('check-marker-ledger') || path.includes('marker-ledger')) {
    return ['check:marker-ledger', 'lint', 'test:marker-ledger'];
  }
  if (path.includes('lint-staged-config')) {
    return ['lint', 'test:lint-staged'];
  }
  if (path.startsWith('scripts/checks/staged/')) {
    return ['lint', 'test:check-staged'];
  }
  // #1777: the spec pins the format:check command shape and proves the cache
  // cannot mask a real finding, so a change to it runs itself.
  if (path.includes('format-check-cache')) {
    return ['lint', 'test:format-check'];
  }
  // #1779: the plan the secret-scan job applies, and the spec that pins both
  // the decision and the workflow wiring.
  if (path.includes('secret-scan-plan')) {
    return ['lint', 'test:secret-scan'];
  }
  // #1796: the affected-job plan the CI lanes read, and the spec that pins both
  // the mapping and the workflow wiring.
  if (path.includes('affected-jobs')) {
    return ['lint', 'test:affected-jobs'];
  }
  // #1789: the generated-artifact drift check and its spec select each other.
  // The check itself runs only in CI's static job - regenerating rewrites the
  // artifact files, so it must never run over a developer's uncommitted work.
  if (path.includes('generated-drift')) {
    return ['lint', 'test:generated-drift'];
  }
  // #1786: the commit-message range checker and its spec select each other.
  // The checker itself runs only in CI's static job, where the range comes
  // from the trigger; a local run has no range to answer for.
  if (path.includes('commit-messages')) {
    return ['lint', 'test:commit-messages'];
  }

  // #2008: the S3 ingress fragment is operator-installed, so its gate is the
  // spec that exercises it rather than the AIHUB virtual-host header check.
  if (path === AVATAR_UPLOAD_LIMIT_FRAGMENT) {
    return ['check:doc-drift', 'test:shell-specs'];
  }

  if (path.includes('nginx')) {
    return ['check:nginx-headers', 'lint'];
  }

  if (CODE_FILE.test(path)) {
    return ['lint', 'test:related'];
  }

  return undefined;
}

/**
 * The documentation drift gate also reads ADRs and operations runbooks and
 * checks paths they reference, so changes or removals under those source roots
 * must select it alongside their other gates.
 * @param {string} p
 * @returns {string[] | undefined}
 */
export function classifyPath(p) {
  const path = norm(p);
  const gates = classifyPathGates(path);
  if (gates === undefined) return undefined;
  // #1347: a change inside a tree the folder-entry ceilings measure selects
  // the check that counts them, so a folder that grows past its ceiling or
  // its recorded baseline fails with the change that grew it. Empty no-gate
  // answers stay empty: the folder count is not a content gate, and adding it
  // to a recorded no-gate answer would replace the full loop with a count.
  const added = [];
  if (gates.length > 0 && FOLDER_ENTRIES_INPUT.test(path)) {
    added.push('check:folder-entries');
  }
  // `type-check` reads TypeScript only; the JavaScript scripts have their own
  // project (#1776), whichever tool-specific branch claimed the path above.
  if (gates.length > 0 && SCRIPT_JAVASCRIPT.test(path)) {
    added.push('type-check:scripts');
  }
  const withFolderEntries =
    added.length > 0 ? sorted(new Set([...gates, ...added])) : gates;
  if (
    !DOC_DRIFT_INPUT.test(path) ||
    withFolderEntries.includes('check:doc-drift')
  )
    return withFolderEntries;
  return sorted(new Set([...withFolderEntries, 'check:doc-drift']));
}

/** @param {Set<string>} gates @returns {string[]} */
function sorted(gates) {
  return [...gates].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * @param {readonly string[]} files
 * @returns {{ gates: string[], fullVerify?: false, reason?: never } | { gates?: never, fullVerify: true, reason: string }}
 */
export function planChangedFiles(files) {
  if (files.length === 0) {
    return { fullVerify: true, reason: 'no changed files resolved' };
  }

  /** @type {Set<string>} */
  const gates = new Set();
  for (const file of files) {
    const matched = classifyPath(file);
    if (matched === undefined) {
      return { fullVerify: true, reason: `unclassified path: ${file}` };
    }
    for (const gate of matched) gates.add(gate);
  }

  // #1460: an explicitly recorded no-gate diff still never reports success
  // having decided nothing; the full loop answers instead.
  if (gates.size === 0) {
    return { fullVerify: true, reason: 'no gate can break the changed files' };
  }

  if (gates.has('test')) gates.delete('test:related');
  return { gates: sorted(gates) };
}

/**
 * The package script and arguments one gate runs. The Jest gate gets the
 * changed `*.spec.ts` files that still exist: Jest itself decides which of them
 * `jest.config.cjs` matches or ignores, so this list is not a second copy of
 * that policy. `undefined` means the gate has nothing to run, because every
 * changed spec was deleted.
 * ponytail: the list travels on the command line; a change touching hundreds of
 * specs can exceed the Windows limit and then fails loudly, not silently.
 *
 * @param {string} gate
 * @param {readonly string[]} files
 * @param {(path: string) => boolean} [exists]
 * @param {(dir: string) => readonly string[]} [listDir]
 * @returns {{ script: string, args: string[] } | undefined}
 */
export function gateInvocation(gate, files, exists = existsSync, listDir) {
  const script = GATE_COMMANDS[gate];
  if (gate === SHELL_SPECS_GATE) {
    const specs = selectShellSpecs(
      files
        .map(norm)
        .filter(
          (file) =>
            ((file.startsWith('scripts/ops/') && file.endsWith('.sh')) ||
              file === 'ops/nginx/aihub-nginx-apply' ||
              file === AVATAR_UPLOAD_LIMIT_FRAGMENT ||
              file.startsWith('ops/logs/')) &&
            exists(file),
        ),
      listDir,
    );
    return specs.length === 0 ? undefined : { script, args: specs };
  }
  if (gate !== JEST_SPECS_GATE) return { script, args: [] };

  const specs = files
    .map(norm)
    .filter((file) => file.endsWith('.spec.ts') && exists(file));
  return specs.length === 0
    ? undefined
    : { script, args: sorted(new Set(specs)) };
}

/** @param {string[]} args @returns {string} */
function defaultGit(args) {
  // execFileSync, not a shell string: a path or ref is an argument, never
  // something to be re-parsed.
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * The union of what the branch changed and what the working tree has not
 * committed yet. Uncommitted work is the common case and the reason this tool
 * exists: a diff that read only commits would report nothing and pass.
 */
/** @param {(args: string[]) => string} [git] @returns {string[]} */
export function resolveChangedFiles(git = defaultGit) {
  const mergeBase = git(['merge-base', 'HEAD', 'origin/main']);
  const chunks = [
    git(['diff', '--no-renames', '--name-only', mergeBase, 'HEAD']),
    git(['diff', '--no-renames', '--name-only']),
    git(['diff', '--no-renames', '--cached', '--name-only']),
    git(['ls-files', '--others', '--exclude-standard']),
  ];

  /** @type {Set<string>} */
  const files = new Set();
  for (const chunk of chunks) {
    for (const line of chunk.split(/\r?\n/)) {
      if (line.trim()) files.add(line.trim());
    }
  }
  return [...files];
}

/**
 * @param {{resolveFiles: () => string[], runGate: (gate: string) => number | Promise<number>, runBatchGates: (gates: string[], heavy?: boolean) => Promise<{failed: string[]}>, runFullVerify: () => unknown}} options
 * @returns {Promise<string>} `full-verify` when it deferred to the whole loop,
 *   `passed` when every selected gate passed, otherwise the gate that failed.
 */
export async function runCheckChanged({
  resolveFiles,
  runGate,
  runBatchGates,
  runFullVerify,
}) {
  /** @type {string[]} */
  let files;
  try {
    files = resolveFiles();
  } catch (error) {
    const message = error instanceof Error ? error.message : undefined;
    console.error(
      '[check:changed] could not resolve the changed set:',
      message,
    );
    runFullVerify();
    return 'full-verify';
  }

  const plan = planChangedFiles(files);
  if (plan.fullVerify === true) {
    console.error(`[check:changed] ${plan.reason}; running the full loop.`);
    runFullVerify();
    return 'full-verify';
  }

  const batch = plan.gates.filter((gate) => BATCHABLE.has(gate));
  if (batch.length > 1) {
    const { failed } = await runBatchGates(batch);
    if (failed.length > 0) {
      const first = failed[0];
      console.error(`[check:changed] gate failed: ${first}`);
      return first;
    }
  }

  const heavy = HEAVY_GATES.filter((gate) => plan.gates.includes(gate));
  if (heavy.length > 1) {
    const { failed } = await runBatchGates(heavy, true);
    if (failed.length > 0) {
      const first = failed[0];
      console.error(`[check:changed] gate failed: ${first}`);
      return first;
    }
  }

  const slow = SLOW_GATES.filter((gate) => plan.gates.includes(gate));
  const quick = plan.gates.filter((gate) => !slow.includes(gate));
  for (const gate of [...quick, ...slow]) {
    if (batch.length > 1 && BATCHABLE.has(gate)) continue;
    if (heavy.length > 1 && heavy.includes(gate)) continue;
    const status = await runGate(gate);
    if (status !== 0) {
      console.error(`[check:changed] gate failed: ${gate}`);
      return gate;
    }
  }

  return 'passed';
}

/**
 * Run a package script. `bun` is a real executable on every platform, so no
 * shell is involved and the changed-file arguments need no quoting.
 */
/** @param {string} script @param {string[]} args @returns {number} */
function runScript(script, args) {
  const result = spawnSync('bun', ['run', script, ...args], {
    stdio: 'inherit',
  });
  return result.status ?? 1;
}

/** @param {string} gate @param {string[]} files @returns {Promise<{code: number, output: string}>} */
async function runBufferedGate(gate, files) {
  const invocation = gateInvocation(gate, files);
  if (!invocation) {
    return {
      code: 0,
      output: `[check:changed] skip ${gate}: no changed spec file exists\n`,
    };
  }
  return new Promise((resolve) => {
    const child = spawn('bun', ['run', invocation.script, ...invocation.args], {
      cwd: process.cwd(),
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      output += String(chunk);
    });
    child.on('error', (error) =>
      resolve({ code: 1, output: `${gate}: ${error.message}\n` }),
    );
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
  });
}

async function main() {
  /** @type {string[]} */
  let files = [];
  let fullVerifyStatus = 1;

  const outcome = await runCheckChanged({
    resolveFiles: () => {
      files = resolveChangedFiles();
      return files;
    },
    runGate: (gate) => {
      const invocation = gateInvocation(gate, files);
      if (!invocation) {
        console.log(
          `[check:changed] skip ${gate}: no changed spec file exists`,
        );
        return 0;
      }
      console.log(
        `[check:changed] bun run ${[invocation.script, ...invocation.args].join(' ')}`,
      );
      return runScript(invocation.script, invocation.args);
    },
    runBatchGates: async (gates, heavy = false) => {
      console.log(`[check:changed] running ${gates.join(', ')}`);
      // Several heavy gates generate the Prisma client when it is stale. Two at
      // once would delete each other's output, so it is current before they start.
      if (heavy && runScript('generate:prisma-contract', []) !== 0) {
        return { failed: ['generate:prisma-contract'] };
      }
      const result = await runBatch({
        gates,
        heavy,
        run: async (gate) => runBufferedGate(gate, files),
        log: (line) => console.log(line),
        error: (line) => console.error(line),
      });
      return { failed: result.failed };
    },
    runFullVerify: () => {
      fullVerifyStatus = runScript('verify', []);
    },
  });

  if (outcome === 'full-verify') {
    console.log(
      fullVerifyStatus === 0
        ? '[check:changed] PASS (full verify ran; no separate bun run verify needed)'
        : '[check:changed] FAIL (full verify)',
    );
    return fullVerifyStatus;
  }
  if (outcome === 'passed') {
    console.log('[check:changed] PASS');
    return 0;
  }
  return 1;
}

/**
 * Whether this module is the script the process was started with.
 *
 * Comparing `import.meta.url` against a hand-built `file://${argv[1]}` string
 * looks right and is wrong on Windows, where `argv[1]` carries backslashes:
 * the comparison never matches, `main` never runs, and the script exits 0
 * having run no gate at all. `pathToFileURL` is the only spelling both
 * platforms agree on.
 */
/** @param {string} moduleUrl @param {string | undefined} argv1 @returns {boolean} */
export function isEntryPoint(moduleUrl, argv1) {
  return (
    typeof argv1 === 'string' &&
    argv1.length > 0 &&
    moduleUrl === pathToFileURL(argv1).href
  );
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main().then(
    (status) => process.exit(status),
    (error) => {
      console.error(error);
      process.exit(1);
    },
  );
}
