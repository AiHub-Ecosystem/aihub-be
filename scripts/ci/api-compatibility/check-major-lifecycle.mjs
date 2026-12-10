import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const VERSION = /^([1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STATUSES = new Set(['supported', 'retired']);

/** @typedef {{successor: number, deprecationAt: string, sunsetAt: string}} MajorSunset */
/** @typedef {{major: number, contractVersion: string, status: 'supported' | 'retired', releasedAt: string, sunset?: MajorSunset}} MajorEntry */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

/** @param {unknown} value @param {string} label @returns {number} */
function instant(value, label) {
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(time)) throw new Error(`${label} is not an ISO 8601 date`);
  return time;
}

/** @param {unknown} value @param {string} label @returns {MajorEntry} */
function parseEntry(value, label) {
  if (!isRecord(value)) throw new Error(`${label} is not an object`);
  const { major, contractVersion, status, releasedAt, sunset } = value;
  if (typeof major !== 'number' || !Number.isSafeInteger(major) || major < 1) {
    throw new Error(`${label}.major must be a positive integer`);
  }
  const version =
    typeof contractVersion === 'string' ? VERSION.exec(contractVersion) : null;
  if (!version || Number(version[1]) !== major) {
    throw new Error(
      `${label}.contractVersion must be SemVer at major ${major}`,
    );
  }
  if (typeof status !== 'string' || !STATUSES.has(status)) {
    throw new Error(`${label}.status must be supported or retired`);
  }
  instant(releasedAt, `${label}.releasedAt`);
  if (sunset !== undefined) {
    if (!isRecord(sunset) || typeof sunset.successor !== 'number') {
      throw new Error(`${label}.sunset needs a successor major`);
    }
    const deprecation = instant(
      sunset.deprecationAt,
      `${label}.sunset.deprecationAt`,
    );
    if (deprecation > instant(sunset.sunsetAt, `${label}.sunset.sunsetAt`)) {
      throw new Error(`${label}.sunset.deprecationAt is after its sunsetAt`);
    }
  } else if (status === 'retired') {
    throw new Error(`${label} is retired without a sunset`);
  }
  return /** @type {MajorEntry} */ (value);
}

/** @param {string} root @returns {MajorEntry[] | undefined} */
function readMajors(root) {
  const path = join(root, 'openapi', 'majors.json');
  if (!existsSync(path)) return undefined;
  const value = /** @type {unknown} */ (JSON.parse(readFileSync(path, 'utf8')));
  if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
  const entries = value.map((entry, index) =>
    parseEntry(entry, `openapi/majors.json[${index}]`),
  );
  if (new Set(entries.map((entry) => entry.major)).size !== entries.length) {
    throw new Error('openapi/majors.json lists a major twice');
  }
  return entries;
}

/** @param {number} time @returns {number} */
function twelveMonthsAfter(time) {
  const date = new Date(time);
  date.setUTCFullYear(date.getUTCFullYear() + 1);
  return date.getTime();
}

/**
 * Guide sections that document a `/v2` flow. The migration sections are the
 * headings reviewers audit for hidden `/v1` calls; endpoint tables and other
 * historical references are not flow dependencies.
 *
 * @param {string} guide
 * @returns {string[]}
 */
export function v2GuideSections(guide) {
  return guide
    .split(/\n(?=##{2,3} )/u)
    .filter(
      (section) =>
        /^#{2,3} .*`\/v2`/u.test(section) ||
        /^#{2,3} .*Async .*grading jobs/iu.test(section),
    );
}

/**
 * Whether a guide section states when, or whether, its `/v1` reference ends.
 *
 * @param {string} section
 * @returns {boolean}
 */
export function statesMigrationEnd(section) {
  return /sunset|retire[sd]?|end date|instead|do not use|no direct successor/iu.test(
    section,
  );
}

/** @param {string} root @param {number} major */
function requireRetirementEvidence(root, major) {
  const path = join(
    root,
    'docs',
    'operations',
    'public-api-retirements',
    `v${major}.json`,
  );
  if (!existsSync(path))
    throw new Error(`/v${major} needs retirement evidence at ${path}`);
  const evidence = /** @type {unknown} */ (
    JSON.parse(readFileSync(path, 'utf8'))
  );
  if (!isRecord(evidence))
    throw new Error(`/v${major} retirement evidence must be an object`);
  const matrixPath = join(root, 'openapi', 'route-compatibility.json');
  if (!existsSync(matrixPath)) {
    throw new Error(`/v${major} needs a generated route compatibility matrix`);
  }
  const matrix = /** @type {unknown} */ (
    JSON.parse(readFileSync(matrixPath, 'utf8'))
  );
  if (!Array.isArray(matrix)) {
    throw new Error(`/v${major} route compatibility matrix must be an array`);
  }
  const unknownCustomerWebDependencies = matrix.filter(
    (entry) =>
      isRecord(entry) &&
      entry.customerWebDependency === 'unknown-until-customer-web-manifest',
  );
  if (unknownCustomerWebDependencies.length > 0) {
    throw new Error(
      `/v${major} cannot retire while the compatibility matrix still records Customer Web dependencies as unknown`,
    );
  }
  const guidePath = join(root, 'docs', 'integration-guide.md');
  if (!existsSync(guidePath)) {
    throw new Error(
      `/v${major} needs the integration guide for the supported-flow check`,
    );
  }
  const guide = readFileSync(guidePath, 'utf8');
  const unsupportedV2Dependencies = v2GuideSections(guide)
    .filter((section) => /`\/v1\//u.test(section))
    .filter((section) => !statesMigrationEnd(section));
  if (unsupportedV2Dependencies.length > 0) {
    throw new Error(
      `/v${major} guide still names /v1 dependencies from /v2 flows without a sunset or migration end`,
    );
  }
  for (const field of [
    'retirementIssue',
    'ownerApproval',
    'customerWebManifest',
    'customerWebMigration',
    'verification',
    'rollbackTarget',
  ]) {
    const value = evidence[field];
    if (typeof value !== 'string' || !/^https:\/\/\S+$/.test(value)) {
      throw new Error(
        `/v${major} retirement evidence needs an HTTPS ${field} link`,
      );
    }
  }
  if (
    !Array.isArray(evidence.supportedDependencies) ||
    evidence.supportedDependencies.length !== 0
  ) {
    throw new Error(
      `/v${major} still has supported dependencies or has not checked them`,
    );
  }
}

/**
 * ADR-0127's major lifecycle, checked from `openapi/majors.json` (generated
 * from `src/catalog/majors/public-api-majors.ts`): which majors have a document, how
 * long a superseded major stays, that a published sunset never moves earlier,
 * and when a major's document may leave. Returns the majors whose document
 * this release may remove because it retires them.
 *
 * @param {string} baseRoot
 * @param {string} candidateRoot
 * @param {ReadonlyMap<number, {info: Record<string, unknown>, 'x-api-major-lifecycle'?: unknown}>} candidateSpecs
 * @param {ReadonlySet<number>} baseSpecMajors
 * @param {Date} today
 * @returns {Set<number>}
 */
export function checkMajorLifecycle(
  baseRoot,
  candidateRoot,
  candidateSpecs,
  baseSpecMajors,
  today,
) {
  const majors = readMajors(candidateRoot);
  if (!majors) throw new Error('Missing openapi/majors.json');
  const byMajor = new Map(majors.map((entry) => [entry.major, entry]));

  const supported = majors.filter((entry) => entry.status === 'supported');
  for (const entry of supported) {
    const document = candidateSpecs.get(entry.major);
    if (!document) {
      throw new Error(
        `Supported /v${entry.major} has no openapi/v${entry.major}.json`,
      );
    }
    if (document.info.version !== entry.contractVersion) {
      throw new Error(
        `openapi/v${entry.major}.json is ${String(document.info.version)} but openapi/majors.json says ${entry.contractVersion}`,
      );
    }
  }
  for (const major of candidateSpecs.keys()) {
    if (byMajor.get(major)?.status !== 'supported') {
      throw new Error(`openapi/v${major}.json is not a supported major`);
    }
  }

  const latest = Math.max(...supported.map((entry) => entry.major));
  for (const entry of majors) {
    if (entry.major === latest) {
      if (entry.sunset) {
        throw new Error(`The newest major /v${latest} cannot have a sunset`);
      }
      continue;
    }
    if (!entry.sunset) {
      throw new Error(`Superseded /v${entry.major} needs a published sunset`);
    }
    const successor = byMajor.get(entry.sunset.successor);
    if (!successor || successor.major <= entry.major) {
      throw new Error(`/v${entry.major} names no later successor major`);
    }
    if (
      Date.parse(entry.sunset.sunsetAt) <
      twelveMonthsAfter(Date.parse(successor.releasedAt))
    ) {
      throw new Error(
        `/v${entry.major} sunset must be at least 12 months after /v${successor.major} is released`,
      );
    }
    if (entry.status === 'supported') {
      const lifecycle = candidateSpecs.get(entry.major)?.[
        'x-api-major-lifecycle'
      ];
      const expected = {
        deprecationAt: entry.sunset.deprecationAt,
        sunsetAt: entry.sunset.sunsetAt,
        successorMajor: entry.sunset.successor,
        successorDocs: `/docs?version=v${entry.sunset.successor}`,
      };
      if (!isDeepStrictEqual(lifecycle, expected)) {
        throw new Error(
          `/v${entry.major} OpenAPI lifecycle must match openapi/majors.json`,
        );
      }
    }
  }

  for (const entry of readMajors(baseRoot) ?? []) {
    const candidate = byMajor.get(entry.major);
    if (!candidate) {
      throw new Error(
        `Candidate drops /v${entry.major} from openapi/majors.json`,
      );
    }
    if (entry.status === 'retired' && candidate.status !== 'retired') {
      throw new Error(`Retired /v${entry.major} cannot be supported again`);
    }
    if (
      entry.sunset &&
      (!candidate.sunset ||
        Date.parse(candidate.sunset.sunsetAt) <
          Date.parse(entry.sunset.sunsetAt))
    ) {
      throw new Error(
        `/v${entry.major} sunset can only move later than ${entry.sunset.sunsetAt}`,
      );
    }
  }

  /** @type {Set<number>} */
  const retiring = new Set();
  for (const major of baseSpecMajors) {
    const entry = byMajor.get(major);
    if (entry?.status !== 'retired' || !entry.sunset) continue;
    if (Date.parse(entry.sunset.sunsetAt) > today.getTime()) {
      throw new Error(
        `/v${major} cannot be retired before its sunset ${entry.sunset.sunsetAt}`,
      );
    }
    requireRetirementEvidence(candidateRoot, major);
    retiring.add(major);
  }
  return retiring;
}
