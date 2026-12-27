import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AI_SERVICE_RECOVERY_KEY_PATTERN } from './redis-ai-service-recovery-gate';

// What ioredis itself sends on connect, besides the gate's own scripts.
const CONNECTION_COMMANDS = ['select', 'client|setinfo', 'info', 'eval'];

function aclGrant(): { keys: string[]; commands: string[] } {
  const readme = readFileSync(
    join(__dirname, '../../../../../../ops/vault/README.md'),
    'utf8',
  );
  const match = /^user aihub_breaker_recovery (.+)$/mu.exec(readme);
  const grant = match?.[1];
  if (grant === undefined)
    throw new Error('README has no aihub_breaker_recovery user line');
  const keys: string[] = [];
  const commands: string[] = [];
  for (const token of grant.trim().split(/\s+/u)) {
    if (token.startsWith('~')) keys.push(token.slice(1));
    if (token.startsWith('+')) {
      commands.push(token.slice(1).replace(/^select\|.*$/u, 'select'));
    }
  }
  return { keys, commands };
}

function scriptCommands(): string[] {
  const sources = [
    'redis-ai-service-recovery-gate.ts',
    'redis-ai-service-recovery-scripts.ts',
  ];
  return [
    ...new Set(
      sources.flatMap((file) =>
        [
          ...readFileSync(join(__dirname, file), 'utf8').matchAll(
            /redis\.call\('([A-Za-z]+)'/g,
          ),
        ].map((match) => (match[1] ?? '').toLowerCase()),
      ),
    ),
  ];
}

// The Redis ACL is provisioned by hand from this README. A script that reads a
// new key or runs a new command is refused with NOPERM, the gate fails closed
// and dispatch to the protected pool pauses.
describe('AI Service recovery ramp Redis ACL documented in ops/vault/README.md', () => {
  it('grants exactly the keyspace the gate reads and writes', () => {
    expect(aclGrant().keys).toEqual([AI_SERVICE_RECOVERY_KEY_PATTERN]);
  });

  it('grants every command the gate scripts and the connection run, and no other', () => {
    const expected = [...scriptCommands(), ...CONNECTION_COMMANDS].sort();

    expect([...aclGrant().commands].sort()).toEqual(expected);
  });
});
