import { loadRuntimeConfiguration } from './runtime-configuration';

const environment = {
  NODE_ENV: 'test',
  AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
  AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
  AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
  AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
  AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
};

describe('process pressure configuration', () => {
  it('defaults every threshold to disabled', () => {
    expect(loadRuntimeConfiguration(environment)).toMatchObject({
      AIHUB_PROCESS_PRESSURE_EVENT_LOOP_ENTER_MS: 0,
      AIHUB_PROCESS_PRESSURE_EVENT_LOOP_EXIT_MS: 0,
      AIHUB_PROCESS_PRESSURE_EVENT_LOOP_MIN_CPU_CORES: 0,
      AIHUB_PROCESS_PRESSURE_HEAP_ENTER_RATIO: 0,
      AIHUB_PROCESS_PRESSURE_HEAP_EXIT_RATIO: 0,
      AIHUB_PROCESS_PRESSURE_HOLD_MS: 20_000,
      AIHUB_PROCESS_PRESSURE_SAMPLE_MS: 1_000,
      AIHUB_PROCESS_PRESSURE_COUNT_ONLY: false,
    });
  });

  it('accepts calibrated thresholds', () => {
    expect(
      loadRuntimeConfiguration({
        ...environment,
        AIHUB_PROCESS_PRESSURE_EVENT_LOOP_ENTER_MS: '250',
        AIHUB_PROCESS_PRESSURE_EVENT_LOOP_EXIT_MS: '150',
        AIHUB_PROCESS_PRESSURE_EVENT_LOOP_MIN_CPU_CORES: '0.5',
        AIHUB_PROCESS_PRESSURE_HEAP_ENTER_RATIO: '0.9',
        AIHUB_PROCESS_PRESSURE_HEAP_EXIT_RATIO: '0.75',
        AIHUB_PROCESS_PRESSURE_HOLD_MS: '30000',
        AIHUB_PROCESS_PRESSURE_SAMPLE_MS: '500',
        AIHUB_PROCESS_PRESSURE_COUNT_ONLY: 'true',
      }),
    ).toMatchObject({
      AIHUB_PROCESS_PRESSURE_EVENT_LOOP_ENTER_MS: 250,
      AIHUB_PROCESS_PRESSURE_EVENT_LOOP_EXIT_MS: 150,
      AIHUB_PROCESS_PRESSURE_EVENT_LOOP_MIN_CPU_CORES: 0.5,
      AIHUB_PROCESS_PRESSURE_HEAP_ENTER_RATIO: 0.9,
      AIHUB_PROCESS_PRESSURE_HEAP_EXIT_RATIO: 0.75,
      AIHUB_PROCESS_PRESSURE_HOLD_MS: 30_000,
      AIHUB_PROCESS_PRESSURE_SAMPLE_MS: 500,
      AIHUB_PROCESS_PRESSURE_COUNT_ONLY: true,
    });
  });

  it.each([
    [
      'AIHUB_PROCESS_PRESSURE_EVENT_LOOP_ENTER_MS',
      '150',
      'AIHUB_PROCESS_PRESSURE_EVENT_LOOP_EXIT_MS',
      '250',
    ],
    [
      'AIHUB_PROCESS_PRESSURE_HEAP_ENTER_RATIO',
      '0.5',
      'AIHUB_PROCESS_PRESSURE_HEAP_EXIT_RATIO',
      '0.75',
    ],
  ])(
    'rejects an exit threshold not below its enter threshold (%s)',
    (enterName, enterValue, exitName, exitValue) => {
      expect(() =>
        loadRuntimeConfiguration({
          ...environment,
          [enterName]: enterValue,
          [exitName]: exitValue,
        }),
      ).toThrow(exitName);
    },
  );

  it.each([
    ['AIHUB_PROCESS_PRESSURE_HEAP_ENTER_RATIO', '1.5'],
    ['AIHUB_PROCESS_PRESSURE_HEAP_EXIT_RATIO', '-0.1'],
    ['AIHUB_PROCESS_PRESSURE_EVENT_LOOP_ENTER_MS', '-1'],
    ['AIHUB_PROCESS_PRESSURE_EVENT_LOOP_MIN_CPU_CORES', '-0.1'],
    ['AIHUB_PROCESS_PRESSURE_EVENT_LOOP_MIN_CPU_CORES', 'Infinity'],
    ['AIHUB_PROCESS_PRESSURE_EVENT_LOOP_MIN_CPU_CORES', '2.1'],
    ['AIHUB_PROCESS_PRESSURE_HOLD_MS', '0'],
    ['AIHUB_PROCESS_PRESSURE_SAMPLE_MS', '0'],
    ['AIHUB_PROCESS_PRESSURE_COUNT_ONLY', 'yes'],
  ])('rejects an out-of-range value (%s)', (name, value) => {
    expect(() =>
      loadRuntimeConfiguration({ ...environment, [name]: value }),
    ).toThrow(name);
  });
});
