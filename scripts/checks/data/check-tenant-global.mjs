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
const SESSION_SET_CONFIG = new RegExp(
  `\\bset_config\\s*\\(\\s*(['"])${TENANT_SETTING}\\1\\s*,\\s*[^,]+,\\s*false\\s*\\)`,
  'gi',
);

const OUTLIVES_REQUEST =
  'Organization identity must not outlive the request that carried it, whether in a JavaScript module or a reused PostgreSQL connection (ADR-0109).';

// Allowlist: file path (relative, posix) -> reason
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
      ...sessionSettingViolations(
        source,
        SESSION_SET_CONFIG,
        "set_config('aihub.organization_id', ..., false)",
      ),
    );
    return violations;
  },
});

run();
