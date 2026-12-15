#!/usr/bin/env node
import { join } from 'node:path';
import process from 'node:process';

import { defineFileVisitorCheck } from '../support/check-runner.mjs';

/**
 * Rejects Organization identity that could outlive the request that carried it:
 * - a module-level (repository-global) mutable variable in `src/modules`;
 * - a session-scoped PostgreSQL tenant setting anywhere in `src`.
 *
 * Organization identity must not outlive the request that carried it, whether
 * in a JavaScript module or in a reused PostgreSQL connection (ADR-0109). The
 * tenant GUC is set only inside the request transaction with `SET LOCAL` or
 * `set_config('aihub.organization_id', ..., true)`.
 */

// broader: identifier contains org/tenant
const TENANT_IDENT = /(organi[sz]ation|tenant)/i;
const TENANT_SETTING = 'aihub\\.organization_id';

// SQL `SET [SESSION] aihub.organization_id`; transaction-scoped SET LOCAL passes.
const SESSION_SET = new RegExp(
  `\\bSET\\s+(?!LOCAL\\b)(?:SESSION\\s+)?(?:"${TENANT_SETTING}"|'${TENANT_SETTING}'|${TENANT_SETTING})(?![\\w.])`,
  'gi',
);

// `set_config('aihub.organization_id', <value>, false)` is session-scoped.
const TENANT_SET_CONFIG = new RegExp(
  `\\bset_config\\s*\\(\\s*(['"])${TENANT_SETTING}\\1`,
  'gi',
);
const SESSION_SCOPE = /^(?:false|'false'|"false")(?:\s*::\s*[a-z_][\w.]*)?$/i;

const OUTLIVES_REQUEST =
  'Organization identity must not outlive the request that carried it, whether in a JavaScript module or a reused PostgreSQL connection (ADR-0109).';

// Allowlist: file path (relative, posix) -> reason; skips only the module-state
// rule, never the session-setting rule.
/** @type {Set<string>} */
const allowlist = new Set();

/** @param {string} source @param {number} index */
function lineNumberAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * @param {string} source
 * @param {RegExp} pattern
 * @param {string} label
 * @returns {Array<{line: number, detail: string}>}
 */
function sessionSettingViolations(source, pattern, label) {
  return Array.from(source.matchAll(pattern), (match) => ({
    line: lineNumberAt(source, match.index ?? 0),
    detail: `session-scoped Organization setting (${label}) is forbidden; use SET LOCAL or set_config(..., true) inside the transaction. ${OUTLIVES_REQUEST}`,
  }));
}

/**
 * The index of the `)` closing the `(` at `openIndex`, or undefined.
 * Tracks nested parentheses and quoted SQL/JS strings.
 *
 * @param {string} source
 * @param {number} openIndex
 * @returns {number | undefined}
 */
function matchingParenthesis(source, openIndex) {
  let depth = 0;
  /** @type {string | undefined} */
  let quote;
  for (let index = openIndex; index < source.length; index += 1) {
    const character = source[index];
    if (quote !== undefined) {
      if (character === '\\') index += 1;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
    } else if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return undefined;
}

/**
 * The top-level arguments of a call, split on commas outside nested calls and
 * quoted strings.
 *
 * @param {string} call
 * @returns {string[]}
 */
function callArguments(call) {
  const openIndex = call.indexOf('(');
  /** @type {string[]} */
  const args = [];
  let start = openIndex + 1;
  let depth = 0;
  /** @type {string | undefined} */
  let quote;
  for (let index = openIndex + 1; index < call.length - 1; index += 1) {
    const character = call[index];
    if (quote !== undefined) {
      if (character === '\\') index += 1;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
    } else if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;
    } else if (character === ',' && depth === 0) {
      args.push(call.slice(start, index));
      start = index + 1;
    }
  }
  args.push(call.slice(start, call.length - 1));
  return args;
}

/**
 * @param {string} source
 * @returns {Array<{line: number, detail: string}>}
 */
function setConfigViolations(source) {
  /** @type {Array<{line: number, detail: string}>} */
  const violations = [];
  for (const match of source.matchAll(TENANT_SET_CONFIG)) {
    const start = match.index ?? 0;
    const openIndex = source.indexOf('(', start);
    const closeIndex = matchingParenthesis(source, openIndex);
    if (closeIndex === undefined) continue;
    const scope = callArguments(source.slice(start, closeIndex + 1))[2]?.trim();
    if (scope === undefined || !SESSION_SCOPE.test(scope)) continue;
    violations.push({
      line: lineNumberAt(source, start),
      detail: `session-scoped Organization setting (set_config('aihub.organization_id', ..., false)) is forbidden; use SET LOCAL or set_config(..., true) inside the transaction. ${OUTLIVES_REQUEST}`,
    });
  }
  return violations;
}

const run = defineFileVisitorCheck({
  directory: () => join(process.cwd(), 'src'),
  successMessage:
    'No module-level tenant state or session-scoped tenant setting found.',
  visitFile: ({ relativePath, source }) => {
    /** @type {Array<{line: number, detail: string}>} */
    const violations = [];
    if (
      relativePath.startsWith('src/modules/') &&
      !allowlist.has(relativePath)
    ) {
      for (const [index, line] of source.split(/\r?\n/).entries()) {
        // top-level let/var declaration (not indented inside a function/class)
        const m = /^\s*(export\s+)?(let|var)\s+([A-Za-z_$][\w$]*)\b/.exec(line);
        if (!m) continue;
        const name = m[3];
        if (!TENANT_IDENT.test(name)) continue;
        violations.push({
          line: index + 1,
          detail: `module-level mutable tenant state \`${name}\` is forbidden; pass Organization identity through RequestContext or application inputs. ${OUTLIVES_REQUEST}`,
        });
      }
    }
    violations.push(
      ...sessionSettingViolations(
        source,
        SESSION_SET,
        'SET / SET SESSION aihub.organization_id',
      ),
      ...setConfigViolations(source),
    );
    return violations;
  },
});

run();
