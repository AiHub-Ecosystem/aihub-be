import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bashExecutable } from '../../../test/support/runtime/bash';

const workflow = readFileSync('.github/workflows/ci.yml', 'utf8').replaceAll(
  '\r\n',
  '\n',
);

it('requires main CI to transfer the live predecessor revisions through a same-run artifact', () => {
  const resolveJob = workflow.slice(
    workflow.indexOf('\n  resolve-active-release:'),
    workflow.indexOf('\n  image:'),
  );
  const imageJob = workflow.slice(
    workflow.indexOf('\n  image:'),
    workflow.indexOf('\n  publish-image:'),
  );

  expect(resolveJob).toContain('name: active-release-revisions');
  expect(resolveJob).toContain('path: ${{ runner.temp }}/active-release.txt');
  expect(resolveJob).toContain('if-no-files-found: error');
  expect(resolveJob).not.toContain('$GITHUB_OUTPUT');
  // #1796: the detector joins the release job as a second `needs` entry, so the
  // dependency is asserted as a list member rather than a single-line value.
  expect(imageJob).toMatch(
    /needs:\n\s+- affected-jobs\n\s+- resolve-active-release/,
  );
  expect(imageJob).toContain(
    "if: github.event_name == 'push' && github.ref == 'refs/heads/main'\n        uses: actions/download-artifact@",
  );
  expect(imageJob).toContain('name: active-release-revisions');
  expect(imageJob).toContain(
    'mapfile -t active_revisions < "$RUNNER_TEMP/active-release.txt"',
  );
  expect(imageJob).not.toContain('needs.resolve-active-release.outputs');
});

describe('reading the active revisions when the host does not answer', () => {
  const stepStart = workflow.indexOf(
    '      - name: Read active tier revisions',
  );
  const run = workflow
    .slice(
      workflow.indexOf('run: |\n', stepStart) + 'run: |\n'.length,
      workflow.indexOf(
        '      - name: Upload active release revisions',
        stepStart,
      ),
    )
    .replace(/^ {10}/gm, '');

  // `failures` lists what the first ssh calls print before they fail. The call
  // count lives in a file: the step runs ssh inside a command substitution.
  function readRevisions(failures: readonly string[]) {
    const root = mkdtempSync(join(tmpdir(), 'ci-active-release-'));
    try {
      const standIns = `
sleep() { :; }
curl() { echo 192.0.2.10; }
timeout() { return 124; }
ssh() {
  cat >/dev/null
  echo x >>"$RUNNER_TEMP/calls"
  local failure
  failure="$(sed -n "$(wc -l <"$RUNNER_TEMP/calls")p" <<<"$FAILURES")"
  if [[ -n "$failure" ]]; then echo "$failure" >&2; return 255; fi
  echo "production active_slot=a sha=${'a'.repeat(40)} service=app"
  echo 'sandbox disabled'
}
`;
      const result = spawnSync(bashExecutable(), ['-s'], {
        input: standIns + run,
        encoding: 'utf8',
        env: {
          PATH: process.env['PATH'] ?? '',
          RUNNER_TEMP: root.replaceAll('\\', '/'),
          AIHUB_SSH_CONFIG: 'stand-in',
          FAILURES: failures.join('\n'),
          VPS_APP_DIR: '/srv/app',
          VPS_HOST: 'vps.example',
        },
      });
      const calls = readFileSync(join(root, 'calls'), 'utf8').length / 2;
      return { ...result, calls };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  const TIMEOUT =
    'ssh: connect to host vps.example port 22: Connection timed out';
  const LOCKED = 'another deploy holds the lock';

  it('stops after three connection timeouts and reports the runner, not the host', () => {
    const result = readRevisions(Array<string>(20).fill(TIMEOUT));

    expect(result.status).toBe(1);
    expect(result.calls).toBe(3);
    expect(result.stderr).toContain('class=connection_timeout');
    expect(result.stderr).toContain(
      'runner_address=192.0.2.10, host_https=unreachable',
    );
    expect(result.stdout + result.stderr).not.toContain('vps.example');
  });

  it('keeps waiting while a deploy holds the host lock', () => {
    const result = readRevisions(Array<string>(10).fill(LOCKED));

    expect(result.status).toBe(0);
    expect(result.calls).toBe(11);
    expect(result.stderr).toContain(LOCKED);
  });

  it('counts only consecutive connection timeouts', () => {
    const result = readRevisions([TIMEOUT, TIMEOUT, LOCKED, TIMEOUT, TIMEOUT]);

    expect(result.status).toBe(0);
    expect(result.calls).toBe(6);
  });
});
