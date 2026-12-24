import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { bashExecutable } from '../../../test/support/runtime/bash';

const SCRIPT = resolve(__dirname, 'request-public-docs.sh').replaceAll(
  '\\',
  '/',
);
const FROM_RUNNER = 'req_01J8QK3M7XW2P5NRTVA9BCDEFG';
const FROM_HOST = 'req_01J8QK3M7XW2P5NRTVA9BCDEFH';
const BLOCKED = 'node() { echo FAIL; return 1; }';

/** Runs the script against stand-ins for the runner's probe and SSH. */
function run(standIns: string) {
  return spawnSync(bashExecutable(), ['-s'], {
    input: `
node() { echo ${FROM_RUNNER}; }
ssh() { echo 'ssh was called' >&2; return 255; }
timeout() { shift; "$@"; }
${standIns}
export -f node ssh timeout
bash '${SCRIPT}' config aihub-deploy api.example
`,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '' },
  });
}

describe('public /docs request for the caller-IP check', () => {
  it('uses the runner when it can reach the public edge', () => {
    const result = run('');

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${FROM_RUNNER}\n`);
    expect(result.stderr).toBe('');
  });

  it('asks from the host when the runner is blocked', () => {
    const result = run(`${BLOCKED}
ssh() { [[ "$*" == '-F config aihub-deploy curl '*' https://api.example/docs' ]] && printf '401 ${FROM_HOST}'; }`);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${FROM_HOST}\n`);
    expect(result.stderr).toContain('asking from the host');
    expect(result.stderr).not.toContain('api.example');
  });

  it.each([
    ['SSH fails', 'return 255'],
    ['the app answers with another status', `printf '200 ${FROM_HOST}'`],
    ['nginx answers without a request ID', "printf '401 '"],
    ['the edge does not answer', "printf '000 '; return 28"],
  ])('fails without printing an ID when %s', (_case, answer) => {
    const result = run(`${BLOCKED}\nssh() { ${answer}; }`);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
  });

  it('is the only way CD gets a request ID, for both tiers', () => {
    const cd = readFileSync(
      resolve(__dirname, '../../../.github/workflows/cd.yml'),
      'utf8',
    );

    expect(
      cd.split('.cd-guard/scripts/ci/deploy/request-public-docs.sh'),
    ).toHaveLength(3);
    expect(cd).not.toContain('probe-public-edge.cjs request-id');
  });
});
