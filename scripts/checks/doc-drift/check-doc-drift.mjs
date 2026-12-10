import { existsSync, readFileSync, readdirSync } from 'node:fs';
import {
  basename,
  dirname,
  join,
  matchesGlob,
  relative,
  resolve,
} from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  codeRabbitConfigDrift,
  pathsFromRole,
} from '../../generate/coderabbit-config.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** @typedef {{relation: string, id: string}} AdrTarget */

/** @param {string} directory @returns {string[]} */
function markdownFiles(directory) {
  if (!existsSync(directory)) return [];

  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.isFile() && entry.name.endsWith('.md') ? [path] : [];
  });
}

/** @param {string} path @returns {string | undefined} */
function adrIdOf(path) {
  return /^(\d{4})-.+\.md$/iu.exec(basename(path))?.[1];
}

/**
 * The canonical Status shape is the list spelling `- Status:` (#1569): 224
 * of 246 records already used it, so normalising the 22 bare-spelling
 * records costs less than teaching every reader two shapes. A bare
 * `Status:` line is rejected by the caller below, not parsed here.
 * @param {string} content @returns {string | undefined}
 */
function statusLine(content) {
  return content
    .split(/\r?\n/u)
    .find((line) => /^\s*-\s+Status\s*:/iu.test(line));
}

/** @param {string} content @returns {string} */
function statusAndRelationLines(content) {
  return content
    .split(/\r?\n/u)
    .filter((line) =>
      /^\s*-?\s*(?:Status|Supersedes?|Amends?|Amended\s+by|Superseded\s+by)(?::|\s)/iu.test(
        line,
      ),
    )
    .join('\n');
}

/** @param {string} target @returns {string} */
function decodeMarkdownTarget(target) {
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

/** @param {string} content @returns {AdrTarget[]} */
function declaredAdrTargets(content) {
  /** @type {AdrTarget[]} */
  const targets = [];

  for (const line of content.split(/\r?\n/u)) {
    const declarations = [
      ...line.matchAll(
        /\b(?:(Amends|Supersedes)|(Amended|Superseded)\s+by)\s*(?::\s*|\s+(?=\[?ADR-\d{4}))/giu,
      ),
    ];

    declarations.forEach((declaration, index) => {
      const start = (declaration.index ?? 0) + declaration[0].length;
      const end = declarations[index + 1]?.index ?? line.length;
      const segment = line.slice(start, end).split(/\s+—\s+/u, 1)[0];
      for (const match of segment.matchAll(/\bADR-(\d{4})\b/giu)) {
        targets.push({
          relation: declaration[1] ?? declaration[2] ?? '',
          id: match[1] ?? '',
        });
      }
    });
  }

  return targets;
}

/** @param {string} path @param {string} content @returns {string[]} */
function missingAdrLinks(path, content) {
  /** @type {string[]} */
  const violations = [];

  for (const match of content.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)) {
    const target = (match[1] ?? '')
      .trim()
      .replace(/^<|>$/gu, '')
      .split(/[?#]/u, 1)[0];
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(target)) continue;

    const decodedTarget = decodeMarkdownTarget(target);

    const targetName = basename(decodedTarget.replaceAll('\\', '/'));
    if (!/^\d{4}-.+\.md$/iu.test(targetName)) continue;

    if (!existsSync(resolve(dirname(path), decodedTarget))) {
      violations.push(
        `${path}: ADR document link targets missing file ${target}`,
      );
    }
  }

  return violations;
}

/** @param {string} rootDir @returns {string[]} */
function missingOperationsPaths(rootDir) {
  /** @type {string[]} */
  const violations = [];
  const operationsDir = resolve(rootDir, 'docs/operations');
  const repoPathPattern =
    /(?<![\w./-])((?:\.\/)?(?:scripts|ops|src|test|docs)\/(?:[\w.*?<>-]+\/)*[\w.*?<>-]+)/gu;
  const markdownLinkPattern = /\[[^\]]*\]\(([^)]+)\)/gu;

  for (const path of markdownFiles(operationsDir)) {
    const lines = readFileSync(path, 'utf8').split(/\r?\n/u);
    lines.forEach((line, index) => {
      /** @type {Set<string>} */
      const repositoryPaths = new Set();
      for (const match of line.matchAll(repoPathPattern)) {
        const repositoryPath = match[1]
          .replace(/^\.\//u, '')
          .replace(/[.,;:]+$/u, '');
        if (/[*?<>]/u.test(repositoryPath)) continue;
        repositoryPaths.add(repositoryPath);
      }

      for (const match of line.matchAll(markdownLinkPattern)) {
        const target = (match[1] ?? '')
          .trim()
          .replace(/^<|>$/gu, '')
          .split(/[?#]/u, 1)[0];
        if (!target || /^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(target)) continue;

        const decodedTarget = decodeMarkdownTarget(target);

        const resolvedTarget = resolve(dirname(path), decodedTarget);
        const repositoryPath = relative(rootDir, resolvedTarget).replaceAll(
          '\\',
          '/',
        );
        if (
          /^(?:scripts|ops|src|test|docs)\//u.test(repositoryPath) &&
          !/[*?<>]/u.test(repositoryPath)
        ) {
          repositoryPaths.add(repositoryPath);
        }
      }

      for (const repositoryPath of repositoryPaths) {
        if (!existsSync(resolve(rootDir, repositoryPath))) {
          violations.push(
            `${path}:${index + 1}: missing repository path ${repositoryPath}`,
          );
        }
      }
    });
  }

  return violations;
}

/** @param {string} content @returns {string} */
function adrTitle(content) {
  const heading = content.split(/\r?\n/u).find((line) => /^#\s+/u.test(line));
  if (heading === undefined) return '';
  return heading
    .replace(/^#\s+/u, '')
    .replace(/^ADR-\d{4}\s*[:\-–—]\s*/iu, '')
    .trim();
}

/** @param {string} content @returns {string | undefined} */
function adrStatusValue(content) {
  const line = statusLine(content);
  if (line === undefined) return undefined;
  return line.replace(/^\s*-\s+Status\s*:\s*/iu, '').trim();
}

/** @param {string} text @returns {string} */
function normalizeIndexCell(text) {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/\\\|/gu, '|')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * @param {string} readmeContent
 * @returns {Map<string, {target: string, title: string, status: string}[]>}
 */
function parseAdrIndex(readmeContent) {
  /** @type {Map<string, {target: string, title: string, status: string}[]>} */
  const rows = new Map();
  for (const line of readmeContent.split(/\r?\n/u)) {
    const match = /^\|\s*\[(\d{4})\]\(([^)]+)\)\s*\|(.*)$/u.exec(line);
    if (match === null) continue;
    const cells = match[3].split(/(?<!\\)\|/u).map((cell) => cell.trim());
    const row = {
      target: decodeMarkdownTarget((match[2] ?? '').trim()),
      title: normalizeIndexCell(cells[0] ?? ''),
      status: normalizeIndexCell(cells[1] ?? ''),
    };
    const id = match[1] ?? '';
    const list = rows.get(id);
    if (list) list.push(row);
    else rows.set(id, [row]);
  }
  return rows;
}

/**
 * The README table must carry one row per ADR file (#2130): a missing row,
 * a row without a file, or a title/status cell that disagrees with the
 * record itself all fail. Trees without a README index are not enforced,
 * matching the fixture style of the existing cases.
 * @param {string} repositoryRoot
 * @param {Map<string, string[]>} byId
 * @returns {string[]}
 */
function adrIndexViolations(repositoryRoot, byId) {
  const readmePath = resolve(repositoryRoot, 'docs/adr/README.md');
  if (!existsSync(readmePath)) return [];
  const rows = parseAdrIndex(readFileSync(readmePath, 'utf8'));
  /** @type {string[]} */
  const violations = [];

  for (const [id, paths] of byId) {
    const list = rows.get(id);
    if (list === undefined) {
      violations.push(`ADR-${id} has no row in docs/adr/README.md`);
      continue;
    }
    if (list.length > 1) {
      violations.push(`ADR-${id} has duplicate rows in docs/adr/README.md`);
      continue;
    }
    const row = list[0];
    const file = paths[0];
    const expectedTarget = basename(file);
    if (basename(row.target.replaceAll('\\', '/')) !== expectedTarget) {
      violations.push(
        `ADR-${id} README row points at ${row.target}, expected ${expectedTarget}`,
      );
    }
    const content = readFileSync(file, 'utf8');
    if (row.title !== normalizeIndexCell(adrTitle(content))) {
      violations.push(`ADR-${id} README title does not match the file heading`);
    }
    const status = adrStatusValue(content);
    if (status !== undefined && row.status !== normalizeIndexCell(status)) {
      violations.push(`ADR-${id} README status does not match its Status line`);
    }
  }

  for (const id of rows.keys()) {
    if (!byId.has(id)) {
      violations.push(
        `docs/adr/README.md lists ADR-${id} but no such ADR file exists`,
      );
    }
  }
  return violations;
}

/** @param {string} [rootDir] @returns {string[]} */
export function findDocDriftViolations(rootDir = REPO_ROOT) {
  const repositoryRoot = resolve(rootDir);
  const adrDir = resolve(repositoryRoot, 'docs/adr');
  const files = markdownFiles(adrDir);
  /** @type {Map<string, string[]>} */
  const byId = new Map();
  for (const path of files) {
    const id = adrIdOf(path);
    if (id !== undefined) {
      const list = byId.get(id);
      if (list) list.push(path);
      else byId.set(id, [path]);
    }
  }
  /** @type {string[]} */
  const violations = [];

  for (const [id, paths] of byId) {
    if (paths.length > 1) {
      const named = paths
        .map((path) => relative(repositoryRoot, path).replace(/\\/g, '/'))
        .sort((a, b) => a.localeCompare(b));
      violations.push(`ADR-${id} has duplicate files: ${named.join(', ')}`);
    }
  }

  for (const path of files) {
    const id = adrIdOf(path);
    if (id === undefined) continue;

    const content = readFileSync(path, 'utf8');
    const status = statusLine(content);
    if (status === undefined) {
      const hasBareStatus = content
        .split(/\r?\n/u)
        .some((line) => /^\s*Status\s*:/iu.test(line));
      violations.push(
        hasBareStatus
          ? `ADR-${id} Status line is not canonical ('- Status:' required)`
          : `ADR-${id} has no Status line`,
      );
    }

    for (const relation of declaredAdrTargets(content)) {
      const targets = byId.get(relation.id);
      if (targets === undefined || targets.length === 0) {
        violations.push(
          `ADR-${id} declares ${relation.relation} ADR-${relation.id}, but that ADR file is missing`,
        );
        continue;
      }

      const re = new RegExp(String.raw`\bADR-${id}\b`, 'iu');
      const satisfied = targets.some((targetPath) => {
        const targetStatus = statusAndRelationLines(
          readFileSync(targetPath, 'utf8'),
        );
        return re.test(targetStatus);
      });
      if (!satisfied) {
        violations.push(
          `ADR-${relation.id} status does not name ADR-${id}, declared by ADR-${id}`,
        );
      }
    }

    violations.push(...missingAdrLinks(path, content));
  }

  violations.push(...adrIndexViolations(repositoryRoot, byId));
  violations.push(...missingOperationsPaths(repositoryRoot));
  return violations;
}

/** @param {string} pattern @returns {string[]} */
function expandBraceAlternatives(pattern) {
  const match = /\{([^}]+)\}/u.exec(pattern);
  if (!match) return [pattern];
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + match[0].length);
  return match[1]
    .split(',')
    .flatMap((alternative) =>
      expandBraceAlternatives(`${prefix}${alternative}${suffix}`),
    );
}

/**
 * Every directory under `prisma` and every non-module tree under `src` must be
 * reachable by a role's file ownership glob. `src/modules` is walked on its own
 * so its nested layout stays the measure. The narrower-claim rule in
 * AGENTS.md resolves overlaps.
 *
 * @param {string} rootDir
 * @returns {string[]}
 */
export function unclaimedRoleDirectories(rootDir = REPO_ROOT) {
  const root = resolve(rootDir);
  const agentsDir = join(root, '.claude/agents');
  if (!existsSync(agentsDir)) return [];

  /** @type {string[]} */
  const patterns = [];
  for (const file of readdirSync(agentsDir)) {
    if (!file.endsWith('.md')) continue;
    const content = readFileSync(join(agentsDir, file), 'utf8');
    for (const path of pathsFromRole(content, `.claude/agents/${file}`)) {
      patterns.push(...expandBraceAlternatives(path));
    }
  }

  /** @type {string[]} */
  const directories = [];
  /** @param {string} directory */
  const walk = (directory) => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const absolute = join(directory, entry.name);
      directories.push(relative(root, absolute).replaceAll('\\', '/'));
      walk(absolute);
    }
  };
  walk(join(root, 'prisma'));
  const srcDir = join(root, 'src');
  if (existsSync(srcDir)) {
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const absolute = join(srcDir, entry.name);
      // `src/modules` is an aggregate of owned modules, not an owner itself.
      if (entry.name !== 'modules') {
        directories.push(relative(root, absolute).replaceAll('\\', '/'));
      }
      walk(absolute);
    }
  }
  directories.sort();

  return directories.flatMap((directory) => {
    const probe = `${directory}/__role_ownership_probe__.ts`;
    return patterns.some((pattern) => matchesGlob(probe, pattern))
      ? []
      : [`${directory}: no role claim in .claude/agents/`];
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const violations = [
    ...findDocDriftViolations(),
    ...codeRabbitConfigDrift(REPO_ROOT),
    ...unclaimedRoleDirectories(REPO_ROOT),
  ];
  if (violations.length > 0) {
    console.error(violations.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('doc-drift: OK');
  }
}
