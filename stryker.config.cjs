const process = require('node:process');

const outputDir =
  process.env.AIHUB_MUTATION_OUTPUT_DIR ?? 'temp/mutation-testing';

/** @type {Readonly<Record<string, readonly string[]>>} */
const targets = {
  core: [
    'src/modules/identity/api-keys/domain/api-key.ts',
    'src/modules/idempotency/application/idempotency-fingerprint.ts',
    'src/common/serialization/canonical-json.ts',
    'src/common/errors/error-code.ts',
    'src/common/errors/error-registry.ts',
    'src/common/security/opaque-token-issuer.ts',
    'src/modules/auth/shared/infrastructure/envelope-cipher.ts',
  ],
  admission: [
    'src/modules/gateway/graded-request/application/admit-graded-request.ts',
    'src/modules/gateway/admission/application/shedding/shedding-policy.ts',
    'src/modules/gateway/admission/application/rate-limit-window.ts',
    'src/modules/gateway/admission/application/sandbox-dispatch-budget-policy.ts',
    'src/modules/metering/quota/application/quota-period.ts',
    'src/common/errors/retry-jitter.ts',
  ],
  dispatch: [
    'src/modules/gateway/dispatch/infrastructure/protection/gradient2-concurrency-limiter.ts',
  ],
  auth: [
    'src/modules/auth/web-sessions/application/refresh/refresh-token-rotation-policy.ts',
    'src/modules/auth/mfa/application/mfa-policy.ts',
    'src/modules/auth/rate-limit/application/auth-caller-group.ts',
    'src/modules/auth/email-delivery/application/send-policy/email-send-daily-budget.policy.ts',
  ],
  boundaries: [
    'src/modules/identity/membership/application/organization-admission.ts',
    'src/downstream/model-text.ts',
    'src/modules/content-proxy/application/cursor-pagination.ts',
    'src/common/security/end-user-id.ts',
  ],
};
const shard = process.env.AIHUB_MUTATION_SHARD;
const mutate =
  shard === undefined ? Object.values(targets).flat() : targets[shard];
if (
  mutate === undefined ||
  (shard !== undefined && !Object.hasOwn(targets, shard))
) {
  throw new Error(`Unknown mutation shard: ${shard}`);
}

module.exports = {
  mutate,
  testRunner: 'jest',
  jest: {
    projectType: 'custom',
    configFile: 'jest.config.cjs',
    config: {
      maxWorkers: 1,
      workerIdleMemoryLimit: undefined,
      testMatch: [
        '**/src/**/*.spec.ts',
        '**/test/**/*.spec.ts',
        '**/scripts/**/*.spec.ts',
      ],
    },
    enableFindRelatedTests: true,
  },
  checkers: ['typescript'],
  tsconfigFile: 'tsconfig.json',
  coverageAnalysis: 'off',
  incremental: true,
  incrementalFile: `${outputDir}/incremental.json`,
  ignorePatterns: ['temp/**'],
  tempDirName: 'temp/stryker-mutation',
  cleanTempDir: 'always',
  reporters: ['progress', 'clear-text', 'html', 'json'],
  htmlReporter: { fileName: `${outputDir}/mutation.html` },
  jsonReporter: { fileName: `${outputDir}/mutation.json` },
  concurrency: 4,
  thresholds: { high: 80, low: 60, break: 95 },
};
