import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

describe('email template generation', () => {
  it('creates and refreshes output, preserves identical output, and rejects read errors', () => {
    const temp = resolve('temp');
    mkdirSync(temp, { recursive: true });
    const root = mkdtempSync(join(temp, 'email-generator-'));
    const script = 'scripts/generate/compile-auth-email-template.mjs';
    const template =
      'src/modules/auth/email-delivery/application/templates/transactional-email.mjml';
    const output = join(
      root,
      dirname(template),
      'transactional-email.template.generated.ts',
    );
    try {
      for (const file of [script, template]) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        copyFileSync(file, join(root, file));
      }
      const generate = () =>
        spawnSync(process.execPath, [join(root, script)], {
          encoding: 'utf8',
          timeout: 15_000,
        });

      expect(generate().status).toBe(0);
      const expected = readFileSync(output, 'utf8');
      expect(expected).toContain('AUTH_TRANSACTIONAL_EMAIL_TEMPLATE');

      const timestamp = new Date('2020-01-01T00:00:00Z');
      utimesSync(output, timestamp, timestamp);
      expect(generate().status).toBe(0);
      expect(statSync(output).mtimeMs).toBe(timestamp.getTime());

      writeFileSync(output, 'outdated');
      expect(generate().status).toBe(0);
      expect(readFileSync(output, 'utf8')).toBe(expected);

      rmSync(output);
      mkdirSync(output);
      const failed = generate();
      expect(failed.status).not.toBe(0);
      expect(failed.stderr).toContain('EISDIR');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
