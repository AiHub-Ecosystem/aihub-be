const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');

/** @param {string} source @param {string} name @returns {string} */
function requiredConstant(source, name) {
  const match = new RegExp(`^readonly ${name}='([^']+)'$`, 'm').exec(source);
  if (match?.[1] === undefined)
    throw new Error(`host job wrapper is missing ${name}`);
  return match[1];
}

/**
 * The image ships dist/ but not src/, so a literal src import works in a
 * checkout and fails in Production. Type-only JSDoc imports are ignored.
 * @param {string} cliSource
 */
function assertNoSourceImports(cliSource) {
  const code = cliSource.replace(/\/\*[\s\S]*?\*\//g, '');
  const match = /(?:import\(|from)\s*['"]([^'"]*\/src\/[^'"]+)['"]/.exec(code);
  if (match !== null) {
    throw new Error(
      `scripts/cli/cli.mjs loads ${match[1]}, which is not in the image; use cliRunnerDescriptor`,
    );
  }
}

/** @param {string} repositoryRoot @returns {string[]} */
function collectHostJobImagePaths(repositoryRoot) {
  const wrapperPath = path.join(
    repositoryRoot,
    'scripts/ops/host-jobs/host-scheduled-job.sh',
  );
  const wrapper = readFileSync(wrapperPath, 'utf8');
  const crontab = readFileSync(
    path.join(repositoryRoot, 'ops/host-jobs/aihub.crontab'),
    'utf8',
  );
  const cliSource = readFileSync(
    path.join(repositoryRoot, 'scripts/cli/cli.mjs'),
    'utf8',
  );
  assertNoSourceImports(cliSource);
  const wrapperPaths = [
    ...crontab.matchAll(/@AIHUB_APP_DIR@(\/[^'"\s]+)/g),
  ].map((match) => match[1]);
  if (wrapperPaths.length === 0) {
    throw new Error('AIHUB crontab does not reference an installed wrapper');
  }

  for (const relativePath of wrapperPaths) {
    const repositoryPath = relativePath.slice(1);
    if (
      !relativePath.startsWith('/') ||
      repositoryPath.includes('..') ||
      path.isAbsolute(repositoryPath)
    ) {
      throw new Error(`unsafe crontab path: ${relativePath}`);
    }
    const hostPath = path.join(repositoryRoot, repositoryPath);
    if (!existsSync(hostPath)) {
      throw new Error(`crontab wrapper path does not exist: ${relativePath}`);
    }
  }

  const commands = [
    ...wrapper.matchAll(/^\s+[a-z-]+\) commands=\(([^)]*)\)/gm),
  ].flatMap((match) => match[1].split(/\s+/).filter(Boolean));
  if (commands.length === 0) {
    throw new Error('host job wrapper does not declare any CLI commands');
  }
  for (const command of commands) {
    if (!new RegExp(`command === ['"]${command}['"]`).test(cliSource)) {
      throw new Error(
        `host job command is not dispatched by scripts/cli/cli.mjs: ${command}`,
      );
    }
  }

  const imagePaths = [
    requiredConstant(wrapper, 'CONTAINER_RUNTIME_ENTRYPOINT'),
    requiredConstant(wrapper, 'CONTAINER_CLI'),
    'scripts/cli/operator-safety.cjs',
    'scripts/cli/avatar-sweep-exit-code.cjs',
  ];
  for (const imagePath of imagePaths) {
    if (imagePath.startsWith('/') || imagePath.split('/').includes('..')) {
      throw new Error(`unsafe container script path: ${imagePath}`);
    }
  }
  return [...new Set(imagePaths.map((imagePath) => `/app/${imagePath}`))];
}

/** @param {string | undefined} image @param {string} [repositoryRoot] */
function checkImagePaths(image, repositoryRoot = process.cwd()) {
  if (image === undefined || image === '')
    throw new Error('usage: host-job-image-check.cjs <image>');
  const imagePaths = collectHostJobImagePaths(repositoryRoot);
  const script =
    'const fs=require("node:fs"); for (const p of process.argv.slice(1)) { if (!fs.existsSync(p)) { console.error(`missing from image: ${p}`); process.exitCode=1; } }';
  const result = spawnSync(
    'docker',
    ['run', '--rm', '--entrypoint', 'node', image, '-e', script, ...imagePaths],
    { stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('host job image path check failed');
  // Exit 2 is the CLI's own usage error, so every startup import resolved.
  // The image runs in a deployed mode, where the CLI requires a database scope.
  const cli = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '--env',
      'AIHUB_RUNTIME_DATABASE_SCOPE=production',
      '--entrypoint',
      'node',
      image,
      'scripts/cli/cli.mjs',
      'image-check',
    ],
    { encoding: 'utf8' },
  );
  if (cli.error) throw cli.error;
  if (cli.status !== 2) {
    throw new Error(
      `scripts/cli/cli.mjs does not start in the image: ${cli.stderr}`,
    );
  }
  process.stdout.write(
    `host job paths exist in ${image}: ${imagePaths.join(', ')}\n`,
  );
}

module.exports = { assertNoSourceImports, collectHostJobImagePaths };

if (require.main === module) {
  try {
    checkImagePaths(process.argv[2]);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : typeof error === 'string' ? error : ''}\n`,
    );
    process.exitCode = 1;
  }
}
