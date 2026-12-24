import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';

import { bashExecutable } from '../../support/runtime/bash';

// A re-run of a half-deployed release must finish it, and a failed attempt must
// not leave the scheduled host jobs suspended (#1381, #1382). The remote script
// of the host-jobs step is run against stand-ins for the deploy helper and the
// host-jobs installer, so the decisions it takes are observed, not assumed.

const workflow = readFileSync(
  resolve(__dirname, '../../../.github/workflows/cd.yml'),
  'utf8',
);

function step(name: string, next: string): string {
  const start = workflow.indexOf(`      - name: ${name}`);
  const end = workflow.indexOf(`      - name: ${next}`);
  if (start < 0 || end < start) {
    throw new Error(`step ${name} not found`);
  }
  return workflow.slice(start, end);
}

function remoteScript(stepText: string): string {
  const open = stepText.indexOf("<<'REMOTE'");
  const close = stepText.indexOf('REMOTE\n', open + 1);
  const body = stepText.slice(stepText.indexOf('\n', open) + 1, close);
  return body
    .split('\n')
    .map((line) => line.replace(/^ {10}/, ''))
    .join('\n');
}

describe('CD SSH connection setup', () => {
  const configureSsh = step('Configure SSH', 'Download the tested predecessor');

  it('allows a slow connection and retries bounded transient network failures', () => {
    expect(configureSsh).toContain("printf '  ConnectTimeout 20\\n'");
    expect(configureSsh).toContain('for attempt in 1 2 3; do');
    expect(configureSsh).toContain(
      '(kex|ssh)_exchange_identification:.*(connection reset|connection closed)',
    );
    expect(configureSsh).toContain(
      'connect to host .*: (connection timed out|operation timed out)',
    );
    expect(configureSsh).toContain(
      'SSH setup failed after 3 attempts (class=%s, status=%s)',
    );
  });

  it('reports a sanitized failure class without exposing SSH stderr', () => {
    expect(configureSsh).toContain('failure_class=non_retryable_ssh_error');
    expect(configureSsh).toContain('class=%s, status=%s');
    expect(configureSsh).not.toContain('cat "$error_file"');
  });

  // Runs the step against a stand-in that, like ssh, prints a connection error
  // only when the log level lets it. LogLevel QUIET hid the timeout, so the step
  // could not classify it and never retried.
  function runWithTimeouts(timeouts: number) {
    const root = mkdtempSync(join(tmpdir(), 'cd-ssh-setup-'));
    try {
      const run = configureSsh
        .slice(configureSsh.indexOf('run: |\n') + 'run: |\n'.length)
        .replace(/^ {10}/gm, '');
      const standIns = `
calls=0
sleep() { :; }
install() { mkdir -p "\${@: -1}"; }
curl() { echo 192.0.2.10; }
timeout() { return 124; }
ssh() {
  calls=$((calls + 1))
  if ((calls > ${timeouts})); then return 0; fi
  if [[ " $* " == *" LogLevel=ERROR "* ]] || ! grep -q 'LogLevel QUIET' "$2"; then
    echo 'ssh: connect to host vps.example port 22: Connection timed out' >&2
  fi
  return 255
}
`;
      return spawnSync(bashExecutable(), ['-s'], {
        input: standIns + run,
        encoding: 'utf8',
        env: {
          PATH: process.env['PATH'] ?? '',
          RUNNER_TEMP: root.replaceAll('\\', '/'),
          GITHUB_ENV: join(root, 'github-env').replaceAll('\\', '/'),
          VPS_PRIVATE_KEY: 'stand-in',
          VPS_KNOWN_HOSTS: 'stand-in',
          VPS_HOST: 'vps.example',
          VPS_USER: 'deploy',
          VPS_PORT: '22',
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('retries a connection timeout until the connection opens', () => {
    const result = runWithTimeouts(2);

    expect(result.stdout).toContain('attempt=2/3');
    expect(result.stdout).toContain('Opened the authenticated shared SSH');
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).not.toContain('vps.example');
  });

  it('reports the runner address, not the host, when every attempt times out', () => {
    const result = runWithTimeouts(3);

    expect(result.status).toBe(255);
    expect(result.stderr).toContain(
      'runner_address=192.0.2.10, host_https=unreachable',
    );
    expect(result.stdout + result.stderr).not.toContain('vps.example');
  });
});

describe('CD shipping the backup scripts', () => {
  // The host is not a git checkout: every file the backup reads at runtime
  // must arrive in the sync step, or the first hourly backup fails after a
  // deploy (#2451).
  const sync = step(
    'Sync deployment files to VPS',
    'Restore host files and schedule after sync failure',
  );
  // The last remote block only chmods and tests the files; every scp line
  // ships one, and it comes before that block.
  const copies = sync.slice(0, sync.lastIndexOf("<<'REMOTE'"));
  const backupScript = readFileSync(
    resolve(__dirname, '../../../scripts/ops/backups/backup-postgres.sh'),
    'utf8',
  );

  it.each([
    ['sourced helpers', /source "\$SCRIPT_DIR\/([^"]+)"/g],
    ['SQL files', /SNAPSHOT_SQL="\$SCRIPT_DIR\/([^"]+)"/g],
    ['cadence helpers', /CADENCE_LIB="\$SCRIPT_DIR\/([^"]+)"/g],
  ])('ships every %s that backup-postgres.sh reads', (_kind, pattern) => {
    const reads = [...backupScript.matchAll(pattern)].map((match) => match[1]);
    expect(reads.length).toBeGreaterThan(0);
    for (const file of reads) {
      const shipped = posix.normalize(`scripts/ops/backups/${file}`);
      expect(copies).toContain(shipped);
    }
  });
});

const TARGET = 'a'.repeat(40);
const OLDER = 'b'.repeat(40);

it.each([false, true])(
  'restores sourced blue-green helpers after failed sync (previously present: %s)',
  (previouslyPresent) => {
    const root = mkdtempSync(join(tmpdir(), 'cd-rate-sync-'));
    const backup = join(root, '.aihub-host-jobs-state/sync-backup');
    const helperDir = join(root, 'scripts/ops/blue-green');
    const rateHelper = join(helperDir, 'rate-counter-cutover.sh');
    const routeHelper = join(helperDir, 'route-withdrawal.sh');
    const nginxHelper = join(helperDir, 'nginx-upstream.sh');
    const hostJobsDir = join(root, 'scripts/ops/host-jobs');
    const watchdog = join(hostJobsDir, 'container-watchdog.sh');
    try {
      mkdirSync(backup, { recursive: true });
      mkdirSync(helperDir, { recursive: true });
      mkdirSync(hostJobsDir, { recursive: true });
      mkdirSync(join(root, '.aihub-host-jobs-candidate'));
      writeFileSync(join(backup, 'ready'), '');
      writeFileSync(
        join(backup, 'blue-green-host.path'),
        'scripts/ops/blue-green/blue-green-host.sh\n',
      );
      writeFileSync(join(backup, 'blue-green-host.sh'), 'old host helper\n');
      writeFileSync(
        join(backup, 'docker-compose.production.yml'),
        'old compose\n',
      );
      writeFileSync(rateHelper, 'new rate helper\n');
      writeFileSync(routeHelper, 'new route helper\n');
      writeFileSync(nginxHelper, 'new nginx helper\n');
      writeFileSync(watchdog, 'new watchdog\n');
      if (previouslyPresent)
        writeFileSync(join(backup, 'container-watchdog.sh'), 'old watchdog\n');
      if (previouslyPresent)
        writeFileSync(
          join(backup, 'route-withdrawal.sh'),
          'old route helper\n',
        );
      if (previouslyPresent)
        writeFileSync(join(backup, 'nginx-upstream.sh'), 'old nginx helper\n');
      if (previouslyPresent)
        writeFileSync(
          join(backup, 'rate-counter-cutover.sh'),
          'old rate helper\n',
        );
      const finish = join(
        root,
        '.aihub-host-jobs-candidate/finish-host-jobs.sh',
      );
      writeFileSync(finish, '#!/usr/bin/env bash\nexit 0\n');
      chmodSync(finish, 0o755);
      const result = spawnSync(bashExecutable(), ['-se'], {
        input: remoteScript(
          step(
            'Restore host files and schedule after sync failure',
            'Deploy Production and verify caller IP',
          ),
        ),
        env: { ...process.env, APP_DIR: root, TARGET_SHA: TARGET },
        encoding: 'utf8',
      });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(readFileSync(join(helperDir, 'blue-green-host.sh'), 'utf8')).toBe(
        'old host helper\n',
      );
      expect(existsSync(rateHelper)).toBe(previouslyPresent);
      expect(previouslyPresent ? readFileSync(rateHelper, 'utf8') : '').toBe(
        previouslyPresent ? 'old rate helper\n' : '',
      );
      expect(existsSync(routeHelper)).toBe(previouslyPresent);
      expect(previouslyPresent ? readFileSync(routeHelper, 'utf8') : '').toBe(
        previouslyPresent ? 'old route helper\n' : '',
      );
      expect(existsSync(nginxHelper)).toBe(previouslyPresent);
      expect(previouslyPresent ? readFileSync(nginxHelper, 'utf8') : '').toBe(
        previouslyPresent ? 'old nginx helper\n' : '',
      );
      expect(existsSync(watchdog)).toBe(previouslyPresent);
      expect(previouslyPresent ? readFileSync(watchdog, 'utf8') : '').toBe(
        previouslyPresent ? 'old watchdog\n' : '',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

function status(lines: readonly string[]): string {
  return `${lines.join('\n')}\n`;
}

function tier(name: string, sha: string): string {
  return `${name} active_slot=a sha=${sha} service=app-${name}`;
}

function runHostJobsStep(
  statusText: string,
  deployOutcome: string,
  stepName = 'Install and smoke the scheduled host jobs',
  nextStep = 'Report active tier revisions',
): { code: number; stderr: string; calls: string } {
  const root = mkdtempSync(join(tmpdir(), 'cd-host-jobs-'));
  try {
    mkdirSync(join(root, 'scripts/ops/blue-green'), { recursive: true });
    mkdirSync(join(root, 'scripts/ops/host-jobs'), { recursive: true });
    mkdirSync(join(root, '.aihub-host-jobs-candidate'), { recursive: true });
    mkdirSync(join(root, '.aihub-host-jobs-state'), { recursive: true });
    writeFileSync(join(root, 'status.txt'), statusText);
    const helper = join(root, 'scripts/ops/blue-green/blue-green-host.sh');
    writeFileSync(helper, '#!/usr/bin/env bash\ncat "$APP_DIR/status.txt"\n');
    const installer = join(root, 'scripts/ops/host-jobs/install-host-jobs.sh');
    writeFileSync(
      installer,
      '#!/usr/bin/env bash\nprintf "%s\\n" "$1" >>"$APP_DIR/calls.txt"\n',
    );
    const finishHelper = join(
      root,
      'scripts/ops/host-jobs/finish-host-jobs.sh',
    );
    writeFileSync(
      finishHelper,
      readFileSync(
        resolve(
          __dirname,
          '../../../scripts/ops/host-jobs/finish-host-jobs.sh',
        ),
        'utf8',
      ),
    );
    const candidateInstaller = join(
      root,
      '.aihub-host-jobs-candidate/install-host-jobs.sh',
    );
    const candidateFinishHelper = join(
      root,
      '.aihub-host-jobs-candidate/finish-host-jobs.sh',
    );
    writeFileSync(candidateInstaller, readFileSync(installer, 'utf8'));
    writeFileSync(candidateFinishHelper, readFileSync(finishHelper, 'utf8'));
    chmodSync(helper, 0o755);
    chmodSync(installer, 0o755);
    chmodSync(finishHelper, 0o755);
    chmodSync(candidateInstaller, 0o755);
    chmodSync(candidateFinishHelper, 0o755);
    const script = remoteScript(step(stepName, nextStep));
    const result = spawnSync(bashExecutable(), ['-se'], {
      input: script,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'] ?? '',
        APP_DIR: root,
        AIHUB_HOST_JOB_METRICS_DIR: join(root, 'metrics'),
        DEPLOY_OUTCOME: deployOutcome,
        TARGET_SHA: TARGET,
      },
    });
    let calls = '';
    try {
      calls = readFileSync(join(root, 'calls.txt'), 'utf8');
    } catch {
      // The installer was never called.
    }
    return { code: result.status ?? -1, stderr: result.stderr, calls };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('CD finishing a half-deployed release', () => {
  describe('the Production step when Production already runs the target', () => {
    const production = step(
      'Deploy Production and verify caller IP',
      'Deploy Sandbox release and verify caller IP',
    );
    const skipStart = production.indexOf(
      'Production already runs target; skipping cutover',
    );
    const skip = production.slice(
      skipStart,
      production.indexOf('\n          else\n', skipStart),
    );

    it('reopens the caller-IP gate before the Sandbox step can need it', () => {
      expect(skip).toContain(
        './scripts/ops/blue-green/blue-green-host.sh resume production',
      );
    });

    it('does not resume over a gate an earlier attempt already left', () => {
      expect(skip).toContain('if [[ -z "$caller_ip_gate" ]]; then');
    });

    it('never rolls Production back on this path', () => {
      expect(skip).not.toContain('recover-gate');
      expect(skip).not.toContain('rollback');
    });
  });

  describe('the host-jobs step', () => {
    it('treats a skipped final health check as a failed deployment', () => {
      expect(
        step(
          'Install and smoke the scheduled host jobs',
          'Report active tier revisions',
        ),
      ).toContain(
        "DEPLOY_OUTCOME: ${{ steps.deploy.outcome == 'success' && 'success' || 'failure' }}",
      );
    });

    it('installs the jobs once both tiers run the target', () => {
      const result = runHostJobsStep(
        status([tier('production', TARGET), tier('sandbox', TARGET)]),
        'success',
      );

      expect(result.code).toBe(0);
      expect(result.calls).toBe('install\n');
    });

    it('keeps the schedule suspended when a failed attempt left tiers mixed', () => {
      const result = runHostJobsStep(
        status([tier('production', TARGET), tier('sandbox', OLDER)]),
        'failure',
      );

      expect(result.code).toBe(1);
      expect(result.calls).toBe('');
      expect(result.stderr).toContain('host jobs remain suspended');
    });

    it('names each tier revision and the target when the tiers are mixed', () => {
      const result = runHostJobsStep(
        status([tier('production', TARGET), tier('sandbox', OLDER)]),
        'failure',
      );

      expect(result.stderr).toContain(
        `active AIHUB tiers run mixed revisions (production=${TARGET.slice(0, 12)} sandbox=${OLDER.slice(0, 12)} target=${TARGET.slice(0, 12)})`,
      );
      expect(result.stderr).not.toContain(TARGET);
    });

    it('keeps the jobs suspended when a successful deploy is still mixed', () => {
      const result = runHostJobsStep(
        status([tier('production', TARGET), tier('sandbox', OLDER)]),
        'success',
      );

      expect(result.code).toBe(1);
      expect(result.calls).toBe('');
      expect(result.stderr).toContain('host jobs remain suspended');
    });

    it('keeps the jobs suspended when sync recovery sees mixed revisions', () => {
      const result = runHostJobsStep(
        status([tier('production', TARGET), tier('sandbox', OLDER)]),
        'failure',
        'Restore host files and schedule after sync failure',
        'Deploy Production and verify caller IP',
      );

      expect(result.code).toBe(1);
      expect(result.calls).toBe('');
      expect(result.stderr).toContain('host jobs remain suspended');
    });

    it('keeps the jobs suspended while a rollout or the gate is unresolved', () => {
      for (const line of [
        'pending=2026-10-29T00:00:00Z production a x y z',
        'caller_ip_gate=production',
      ]) {
        const result = runHostJobsStep(
          status([tier('production', TARGET), tier('sandbox', OLDER), line]),
          'failure',
        );

        expect(result.code).toBe(1);
        expect(result.calls).toBe('');
      }
    });
  });
});
