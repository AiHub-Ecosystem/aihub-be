/**
 * This one spec waits on real PostgreSQL timeouts for about 220 s of a 530 s
 * lane, so CI runs it on a runner of its own. `DB_LANE_SHARD` picks the half;
 * unset runs the whole lane, which is what a developer gets.
 */
const EMAIL_WAL_SPEC =
  '<rootDir>/test/db/auth/email-delivery/outbox/email-outbox-wal-consumer.spec.ts';
const shard = process.env.DB_LANE_SHARD?.trim() ?? '';
if (!['', 'email-wal', 'rest'].includes(shard)) {
  throw new Error(`Unknown DB_LANE_SHARD: ${shard}`);
}

/**
 * The database-backed lane. Kept separate from the default unit-test config so
 * the fast lane stays fast and still runs with no database present.
 *
 * @type {import('jest').Config}
 */
module.exports = {
  testEnvironment: 'node',
  rootDir: '.',
  setupFiles: [
    '<rootDir>/test/runtime-secret-env.ts',
    '<rootDir>/test/silence-nest-logger.ts',
  ],
  globalSetup: '<rootDir>/test/db/shared/global-setup.ts',
  globalTeardown: '<rootDir>/test/db/shared/global-teardown.ts',
  transform: {
    '^.+\\.(?:[cm]?js|ts)$': ['@swc/jest'],
  },
  testMatch: [
    shard === 'email-wal' ? EMAIL_WAL_SPEC : '<rootDir>/test/db/**/*.spec.ts',
  ],
  testPathIgnorePatterns: [
    '/node_modules/',
    '<rootDir>/test/db/tenant-isolation/',
    // Crash workers run only as children of the spec that kills them.
    '\\.worker\\.spec\\.ts$',
    ...(shard === 'rest' ? [EMAIL_WAL_SPEC] : []),
  ],
  // Prisma ORM 8's runtime dependencies and path-to-regexp 9 are ESM.
  // fast-check 5 and pure-rand need the same transform for model-based specs.
  transformIgnorePatterns: [
    '/node_modules/(?!\\.pnpm/@prisma\\+|\\.pnpm/@ark\\+|\\.pnpm/@noble\\+|\\.pnpm/arktype|\\.pnpm/arkregex|\\.pnpm/uniku|\\.pnpm/@nestjs\\+|\\.pnpm/@fastify\\+|\\.pnpm/jose|\\.pnpm/kysely|\\.pnpm/path-to-regexp|\\.pnpm/fast-check|\\.pnpm/pure-rand|@prisma/|@ark/|@noble/|arktype/|arkregex/|uniku/|@nestjs/|@fastify/|jose/|kysely/|path-to-regexp/|fast-check/|pure-rand/|.pnpm/cookie|cookie/)',
  ],
  testTimeout: 30_000,
  clearMocks: true,
};
