import { spawnSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const { createTestSigningKey } = require('./test-signing-key.cjs') as {
  createTestSigningKey: () => string;
};

describe('test signing key', () => {
  it('creates a fresh RSA-2048 PKCS8 fixture without using application secrets', () => {
    const first = createTestSigningKey();
    const second = createTestSigningKey();
    expect(first).toMatch(/^-----BEGIN PRIVATE KEY-----/);
    expect(second).not.toBe(first);
    const parsed = createPrivateKey(first);
    expect(parsed.asymmetricKeyType).toBe('rsa');
    expect(parsed.asymmetricKeyDetails?.modulusLength).toBe(2048);
  });

  it('shares one fixture across isolated Bun files and refreshes it for the next run', () => {
    mkdirSync('temp', { recursive: true });
    const directory = mkdtempSync(resolve('temp/test-signing-key-'));
    const probe = `
      import { createHash, createPublicKey } from 'node:crypto';
      if (process.env.AIHUB_USER_ACCESS_JWT_PRIVATE_KEY !== process.env.AIHUB_TEST_USER_ACCESS_JWT_PRIVATE_KEY)
        throw new Error('runner fixture was not restored');
      const publicPem = createPublicKey(process.env.AIHUB_USER_ACCESS_JWT_PRIVATE_KEY)
        .export({ type: 'spki', format: 'pem' });
      console.log('fixture-fingerprint:' + createHash('sha256').update(publicPem).digest('hex'));
      process.env.AIHUB_USER_ACCESS_JWT_PRIVATE_KEY = 'changed by a suite';
    `;
    try {
      const path = resolve(directory, 'probe.ts');
      writeFileSync(path, probe);
      const run = (): string[] => {
        const result = spawnSync(
          'node',
          [
            'scripts/cli/run-bun-test.mjs',
            '--preload',
            path,
            './src/common/is-record.spec.ts',
            './src/common/security/constant-time-equals.spec.ts',
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              AIHUB_USER_ACCESS_JWT_PRIVATE_KEY: 'inherited application key',
              AIHUB_TEST_USER_ACCESS_JWT_PRIVATE_KEY: 'inherited test key',
            },
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        // Parallel workers print to stderr, a single process to stdout.
        return [
          ...`${result.stdout}${result.stderr}`.matchAll(
            /fixture-fingerprint:([a-f0-9]{64})/g,
          ),
        ].map((match) => match[1] ?? '');
      };
      const first = run();
      const second = run();
      expect(first).toHaveLength(2);
      expect(second).toHaveLength(2);
      expect(first[0]).toBe(first[1]);
      expect(second[0]).toBe(second[1]);
      expect(second[0]).not.toBe(first[0]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
