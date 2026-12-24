import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { bashExecutable } from '../../../test/support/runtime/bash';

const SCRIPT = resolve(__dirname, 'route-ssh-through-tunnel.sh').replaceAll(
  '\\',
  '/',
);
const CONFIG = 'Host aihub-deploy\n  HostName vps.example\n';
const SECRETS = {
  TUNNEL_SERVICE_HOSTNAME: 'tunnel.example',
  TUNNEL_SERVICE_TOKEN_ID: 'token-id.access',
  TUNNEL_SERVICE_TOKEN_SECRET: 'token-secret',
};

/** Runs the script against stand-ins for the network and the SSH client. */
function run(standIns: string, env: Record<string, string> = SECRETS) {
  const root = mkdtempSync(join(tmpdir(), 'ssh-tunnel-'));
  try {
    const config = join(root, 'config');
    writeFileSync(config, CONFIG);
    const result = spawnSync(bashExecutable(), ['-s'], {
      input: `
curl() { while (($#)); do [[ "$1" != --output ]] || : >"$2"; shift; done; }
sha256sum() { cat >/dev/null; }
ssh() { return 0; }
${standIns}
export -f curl sha256sum ssh
bash '${SCRIPT}' '${config.replaceAll('\\', '/')}' aihub-deploy
`,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', ...env },
    });
    const wrapper = join(root, 'tunnel-proxy');
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      config: readFileSync(config, 'utf8'),
      wrapper: existsSync(wrapper) ? readFileSync(wrapper, 'utf8') : '',
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('SSH route through the tunnel', () => {
  it('uses the tunnel once a test connection succeeds', () => {
    const result = run('');

    expect(result.status).toBe(0);
    expect(result.output).toContain('SSH route: tunnel.');
    expect(result.config).toMatch(
      /^Host aihub-deploy\n {2}HostName vps\.example\n {2}ProxyCommand \S+\/tunnel-proxy\n$/,
    );
    expect(result.wrapper).toContain(
      'TUNNEL_SERVICE_TOKEN_SECRET=token-secret',
    );
    expect(result.wrapper).toContain('access ssh');
  });

  it.each([
    ['the tunnel does not connect', 'ssh() { return 255; }', SECRETS],
    ['the download fails', 'curl() { return 22; }', SECRETS],
    ['the checksum differs', 'sha256sum() { return 1; }', SECRETS],
    [
      'a secret is missing',
      '',
      { ...SECRETS, TUNNEL_SERVICE_TOKEN_SECRET: '' },
    ],
  ])('keeps SSH direct and the job alive when %s', (_case, standIns, env) => {
    const result = run(standIns, env);

    expect(result.status).toBe(0);
    expect(result.output).toContain('SSH route: direct');
    expect(result.config).toBe(CONFIG);
  });

  it('never prints the tunnel hostname or the token', () => {
    for (const standIns of ['', 'ssh() { return 255; }']) {
      const { output } = run(standIns);
      for (const value of Object.values(SECRETS)) {
        expect(output).not.toContain(value);
      }
    }
  });

  it('runs before each workflow step that opens SSH to the host', () => {
    const read = (file: string) =>
      readFileSync(
        resolve(__dirname, '../../../.github/workflows', file),
        'utf8',
      );
    const cd = read('cd.yml');
    const ci = read('ci.yml');
    const call = 'scripts/ci/deploy/route-ssh-through-tunnel.sh "$ssh_';

    expect(cd.indexOf(call)).toBeGreaterThan(-1);
    expect(cd.indexOf(call)).toBeLessThan(cd.indexOf('-MNf aihub-deploy'));
    expect(ci.indexOf(call)).toBeGreaterThan(-1);
    expect(ci.indexOf(call)).toBeLessThan(
      ci.indexOf('- name: Read active tier revisions'),
    );
  });
});
