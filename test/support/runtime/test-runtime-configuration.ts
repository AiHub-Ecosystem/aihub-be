import {
  type RuntimeConfiguration,
  replaceRuntimeConfiguration,
} from '@/config/runtime-configuration';

/**
 * The test composition root's runtime configuration (#1551).
 *
 * A Nest spec passes the variables it needs here instead of assigning
 * `process.env`: the values go through the same schema and validation as boot,
 * and `process.env` is left as the Jest setup file made it. The baseline is
 * that setup's environment (test secrets, `NODE_ENV=test`); a value of
 * `undefined` removes a variable from it. Call it before compiling the module
 * under test. It replaces the snapshot, so a consumer that already read the
 * old one does not keep the old values.
 */
const BASELINE_KEY = Symbol.for('aihub.testRuntimeEnvBaseline');
type EnvBaselineHost = Record<
  symbol,
  Record<string, string | undefined> | undefined
>;

/**
 * Captures the test setup's environment once per worker process. Suites that
 * boot the app can load the local `.env` into `process.env`; without the
 * capture, that leak would silently change the baseline later suites see.
 * The stash sits on `process`, not `globalThis`: Jest gives each test file a
 * fresh sandbox global, but the worker's `process` object is shared.
 */
export function captureTestRuntimeEnvBaseline(): void {
  const host = process as unknown as EnvBaselineHost;
  host[BASELINE_KEY] ??= { ...process.env };
}

function testEnvBaseline(): Record<string, string | undefined> {
  const host = process as unknown as EnvBaselineHost;
  return host[BASELINE_KEY] ?? process.env;
}

export function useTestRuntimeConfiguration(
  overrides: Readonly<Record<string, string | undefined>> = {},
): RuntimeConfiguration {
  return replaceRuntimeConfiguration({ ...testEnvBaseline(), ...overrides });
}
