import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const REPOSITORY_ROOT = resolve(__dirname, '..', '..', '..', '..', '..');
const PROBE = join(
  REPOSITORY_ROOT,
  'test/fixtures/avatar-publication-rejection-probe.ts',
);

interface ScenarioResult {
  readonly name: string;
  readonly errorCode: string;
  readonly pendingAfterTransactionFailure: boolean;
  readonly avatarsAfterFailure: number;
  readonly auditsAfterFailure: number;
  readonly pendingWriteAfterFailure: boolean;
  readonly retryCreated: boolean;
  readonly retryAssetId: string;
  readonly auditsAfterRetry: number;
}

interface ProbeResult {
  readonly ok: boolean;
  readonly scenarios: ScenarioResult[];
}

// The child runs under Node's default unhandled-rejection mode on purpose
// (#2117): an unobserved transaction rejection must kill it, not be
// swallowed by a flag or a listener here.
describe('Avatar publication transaction rejection (#2117)', () => {
  it('keeps a transaction failure request-scoped while storage publication is pending', () => {
    let stdout: string;
    try {
      // Spawn Node explicitly: the policy under test is Node's (CI installs Node 22), and `process.execPath` is Bun in the default lane.
      stdout = execFileSync('node', ['--import', 'tsx', PROBE], {
        cwd: REPOSITORY_ROOT,
        encoding: 'utf8',
        timeout: 60_000,
      });
    } catch (error) {
      const failure = error as {
        readonly stdout?: string | Buffer;
        readonly stderr?: string | Buffer;
        readonly message?: string;
      };
      const text = (value: string | Buffer | undefined) =>
        value === undefined ? '' : value.toString();
      throw new Error(
        `Avatar publication probe failed: ${text(failure.stderr)} ${text(failure.stdout)} ${failure.message ?? ''}`,
      );
    }

    const line = stdout
      .split('\n')
      .find((entry) => entry.startsWith('AVATAR_PUBLICATION_GATE_RESULT '));
    if (line === undefined) {
      throw new Error(`Avatar publication probe printed no result: ${stdout}`);
    }
    const result = JSON.parse(
      line.slice('AVATAR_PUBLICATION_GATE_RESULT '.length),
    ) as ProbeResult;

    expect(result.ok).toBe(true);
    expect(result.scenarios.map((scenario) => scenario.name)).toEqual([
      'storage-success',
      'storage-failure',
    ]);
    for (const scenario of result.scenarios) {
      expect(scenario.errorCode).toBe('DATABASE_UNAVAILABLE');
      expect(scenario.pendingAfterTransactionFailure).toBe(true);
      expect(scenario.avatarsAfterFailure).toBe(0);
      expect(scenario.auditsAfterFailure).toBe(0);
      expect(scenario.pendingWriteAfterFailure).toBe(false);
      expect(scenario.retryCreated).toBe(true);
      expect(scenario.retryAssetId).toBe('ava_01J00000000000000000000001');
      expect(scenario.auditsAfterRetry).toBe(1);
    }
  }, 60_000);
});
