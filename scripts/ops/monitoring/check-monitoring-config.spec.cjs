/// <reference types="node" />

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

/** @typedef {{host_ip?: string, target?: number, published?: string, protocol?: string} | string} MonitoringPort */
/** @typedef {{target: string, read_only?: boolean}} MonitoringVolume */
/** @typedef {{command?: string[], ports?: MonitoringPort[], volumes?: MonitoringVolume[], networks?: {monitoring?: {ipv4_address?: string}, backend?: object | null}, build?: {args?: Record<string, string>}, user?: string, privileged?: boolean, cap_add?: string[], profiles?: string[], mem_limit?: string | number, cpus?: number, read_only?: boolean, [key: string]: unknown}} MonitoringService */
/** @typedef {{services: Record<string, MonitoringService>}} MonitoringCompose */

const monitoringConfig = /** @type {{
  buildMonitoringCheckCommands: (repositoryRoot: string) => Array<{label: string, command: string, args: string[]}>,
  runMonitoringChecks: (execute?: (command: string, args: string[], options?: object) => {status: number | null, error: Error | null, stdout?: string, stderr?: string}, repositoryRoot?: string) => void,
  validateExporterCompose: (compose: unknown) => string[],
}} */ (require('./check-monitoring-config.cjs'));
const {
  buildMonitoringCheckCommands,
  runMonitoringChecks,
  validateExporterCompose,
} = monitoringConfig;

const PROMETHEUS_IMAGE =
  'prom/prometheus:v3.13.4@sha256:87861b8cf91579109319ebc300f3f1060e6da9c05d6ae8ad15a20c879e84e32e';
const BLACKBOX_IMAGE =
  'quay.io/prometheus/blackbox-exporter:v0.28.0@sha256:e753ff9f3fc458d02cca5eddab5a77e1c175eee484a8925ac7d524f04366c2fc';

/** @returns {MonitoringCompose} */
function validExporterCompose() {
  const services = {
    'prometheus-aihub': {
      image: PROMETHEUS_IMAGE,
      command: [
        '--config.file=/etc/prometheus/prometheus.yml',
        '--storage.tsdb.path=/prometheus',
        '--storage.tsdb.retention.time=35d',
        '--storage.tsdb.retention.size=2GB',
      ],
      ports: [
        {
          host_ip: '127.0.0.1',
          target: 9090,
          published: '9094',
          protocol: 'tcp',
        },
      ],
      volumes: [
        {
          target: '/etc/prometheus/sandbox-targets',
          read_only: true,
        },
      ],
      networks: { monitoring: { ipv4_address: '172.27.0.12' } },
      mem_limit: '256m',
      cpus: 0.35,
    },
    'node-exporter': {
      command: ['--web.listen-address=127.0.0.1:9100'],
      network_mode: 'host',
      mem_limit: '96m',
      cpus: 0.1,
    },
    cadvisor: {
      command: ['--listen_ip=127.0.0.1', '--port=19101'],
      network_mode: 'host',
      mem_limit: '192m',
      cpus: 0.25,
      profiles: ['container-metrics'],
      volumes: [
        { target: '/var/run/docker.sock', read_only: true },
        { target: '/run/containerd/containerd.sock', read_only: true },
      ],
    },
    'postgres-exporter': {
      command: ['--web.listen-address=127.0.0.1:9187'],
      network_mode: 'host',
      user: '1000:1000',
      mem_limit: '96m',
      cpus: 0.1,
    },
    'redis-exporter': {
      command: ['--web.listen-address=:9121', '--config-command=-'],
      networks: { backend: {} },
      ports: ['127.0.0.1:9121:9121'],
      user: '1000:1000',
      environment: {
        REDIS_ADDR: 'redis://aihub_exporter@redis-production:6379',
      },
      mem_limit: '64m',
      cpus: 0.1,
    },
    'blackbox-exporter': {
      command: ['--web.listen-address=:9115'],
      networks: { monitoring: {} },
      mem_limit: '64m',
      cpus: 0.1,
    },
    'ssh-tunnel': {
      build: { args: { AIHUB_MONITORING_UID_GID: '1004:1004' } },
      network_mode: 'host',
      user: '1004:1004',
      command: [
        '172.27.0.1:19103:127.0.0.1:19103',
        '172.27.0.1:19104:127.0.0.1:19104',
        '172.27.0.1:19105:127.0.0.1:19105',
        '172.27.0.1:19106:127.0.0.1:9121',
      ],
      mem_limit: '32m',
      cpus: 0.05,
    },
  };
  return {
    services: Object.fromEntries(
      Object.entries(services).map(([name, service]) => [
        name,
        {
          ...service,
          read_only: true,
          cap_drop: ['ALL'],
          security_opt: ['no-new-privileges:true'],
          pids_limit: 64,
        },
      ]),
    ),
  };
}

void test('validates the exporter Compose file and Prometheus config and rules', () => {
  const root = 'D:/repo';
  const directory = path.resolve(root, 'ops/monitoring');
  const mount = `type=bind,source=${directory},target=/etc/prometheus,readonly`;
  const commands = buildMonitoringCheckCommands(root);

  assert.equal(commands.length, 5);
  assert.deepEqual(commands[0], {
    label: 'docker compose monitoring exporters config',
    command: 'docker',
    args: [
      'compose',
      '--env-file',
      path.join(directory, '.env.example'),
      '--profile',
      '*',
      '-f',
      path.join(directory, 'exporters.compose.yml'),
      'config',
      '--format',
      'json',
    ],
  });
  assert.deepEqual(commands[1], {
    label: 'promtool check Prometheus config',
    command: 'docker',
    args: [
      'run',
      '--rm',
      '--mount',
      mount,
      '--entrypoint',
      'promtool',
      PROMETHEUS_IMAGE,
      'check',
      'config',
      '/etc/prometheus/prometheus.yml',
    ],
  });
  assert.deepEqual(commands[2], {
    label: 'promtool check alert rules',
    command: 'docker',
    args: [
      'run',
      '--rm',
      '--mount',
      mount,
      '--entrypoint',
      'promtool',
      PROMETHEUS_IMAGE,
      'check',
      'rules',
      '/etc/prometheus/alert.rules.yml',
    ],
  });
  assert.deepEqual(commands[3], {
    label: 'promtool test alert rules',
    command: 'docker',
    args: [
      'run',
      '--rm',
      '--mount',
      mount,
      '--entrypoint',
      'promtool',
      PROMETHEUS_IMAGE,
      'test',
      'rules',
      '/etc/prometheus/alert.rules.test.yml',
      '/etc/prometheus/alert.rules.long.test.yml',
    ],
  });
  assert.deepEqual(commands[4], {
    label: 'blackbox_exporter check probe config',
    command: 'docker',
    args: [
      'run',
      '--rm',
      '--mount',
      mount,
      '--entrypoint',
      'blackbox_exporter',
      BLACKBOX_IMAGE,
      '--config.check',
      '--config.file=/etc/prometheus/blackbox.yml',
    ],
  });
});

void test('rejects malformed service fields before reading them', () => {
  const compose = /** @type {unknown} */ ({
    services: { 'node-exporter': { command: 42 } },
  });

  assert.throws(
    () => validateExporterCompose(compose),
    /node-exporter has an invalid monitoring service definition/,
  );
});

void test('scrapes both application metrics endpoints through private forwards', () => {
  const prometheus = readFileSync(
    path.resolve(__dirname, '../../../ops/monitoring/prometheus.yml'),
    'utf8',
  );
  assert.match(
    prometheus,
    /job_name: aihub-production-app\s+metrics_path: \/metrics\s+static_configs:\s+- targets: \[172\.27\.0\.1:19103\]/,
  );
  assert.match(
    prometheus,
    /job_name: aihub-sandbox-app\s+metrics_path: \/metrics\s+file_sd_configs:\s+- files: \[\/etc\/prometheus\/sandbox-targets\/targets\.yml\]/,
  );
  // PgBouncer is not deployed until the database-pooler rollout, which
  // restores this job; until then its target could only be down.
  assert.doesNotMatch(prometheus, /job_name: aihub-pgbouncer/);
  // #1960: the self-scrape makes a size-triggered deletion alertable.
  assert.match(
    prometheus,
    /job_name: aihub-prometheus\s+static_configs:\s+- targets: \[localhost:9090\]/,
  );
  const alertRules = readFileSync(
    path.resolve(__dirname, '../../../ops/monitoring/alert.rules.yml'),
    'utf8',
  );
  assert.match(alertRules, /alert: AIHUBPgBouncerMetricsUnavailable/);
  assert.match(
    alertRules,
    /aihub_pgbouncer_scrape_success\{job="aihub-pgbouncer"\} == 0/,
  );
  const sandboxTargets = readFileSync(
    path.resolve(
      __dirname,
      '../../../ops/monitoring/sandbox-targets/targets.yml',
    ),
    'utf8',
  );
  assert.match(sandboxTargets, /targets: \[172\.27\.0\.1:19104\]/);
  // #2313: one target per deployment slot, never the routed /metrics path.
  for (const slot of ['a', 'b']) {
    assert.match(
      prometheus,
      new RegExp(
        `environment: production\\s+slot: ${slot}\\s+__metrics_path__: /metrics/slot-${slot}\\n`,
      ),
    );
    assert.match(
      sandboxTargets,
      new RegExp(
        `environment: sandbox\\s+slot: ${slot}\\s+__metrics_path__: /metrics/slot-${slot}\\n`,
      ),
    );
  }
  assert.doesNotMatch(
    prometheus,
    /labels: \{ host: production, environment: (production|sandbox) \}/,
  );
  assert.throws(
    () =>
      validateExporterCompose({
        services: {
          ...validExporterCompose().services,
          'ssh-tunnel': {
            ...validExporterCompose().services['ssh-tunnel'],
            command: ['172.27.0.1:19103:127.0.0.1:19103'],
          },
        },
      }),
    /metrics forward :19104/,
  );
});

void test('stops at the first invalid monitoring config', () => {
  /** @type {Array<[string, string[]]>} */
  const executed = [];
  assert.throws(
    () =>
      runMonitoringChecks((command, args) => {
        executed.push([command, args]);
        return {
          status: executed.length === 1 ? 1 : 0,
          error: null,
          stderr: 'compose diagnostic from fixture',
        };
      }, 'D:/repo'),
    /docker compose monitoring exporters config failed: compose diagnostic from fixture/,
  );
  assert.equal(executed.length, 1);
});

void test('accepts loopback or private exporter listeners without published ports', () => {
  assert.deepEqual(validateExporterCompose(validExporterCompose()), [
    'prometheus-aihub',
    'node-exporter',
    'cadvisor',
    'postgres-exporter',
    'redis-exporter',
    'blackbox-exporter',
    'ssh-tunnel',
  ]);
});

void test('accepts Compose network attachments without per-network options', () => {
  const compose = validExporterCompose();
  assert.ok(compose.services['redis-exporter'].networks);
  compose.services['redis-exporter'].networks.backend = null;
  assert.doesNotThrow(() => validateExporterCompose(compose));
});

void test('reserves the source address used by host firewall rules', () => {
  const compose = validExporterCompose();
  assert.ok(compose.services['prometheus-aihub'].networks?.monitoring);
  compose.services['prometheus-aihub'].networks.monitoring.ipv4_address =
    '172.27.0.13';
  assert.throws(
    () => validateExporterCompose(compose),
    /reserved monitoring-network address/,
  );
});

void test('requires read-only Docker and containerd sockets for cAdvisor', () => {
  const missingContainerdSocket = validExporterCompose();
  assert.ok(missingContainerdSocket.services.cadvisor.volumes);
  missingContainerdSocket.services.cadvisor.volumes =
    missingContainerdSocket.services.cadvisor.volumes.filter(
      (volume) => volume.target !== '/run/containerd/containerd.sock',
    );
  assert.throws(
    () => validateExporterCompose(missingContainerdSocket),
    /containerd socket mount must be read-only/,
  );

  const writableContainerdSocket = validExporterCompose();
  assert.ok(writableContainerdSocket.services.cadvisor.volumes);
  writableContainerdSocket.services.cadvisor.volumes[1].read_only = false;
  assert.throws(
    () => validateExporterCompose(writableContainerdSocket),
    /containerd socket mount must be read-only/,
  );
});

void test('requires secret-reading services to use non-root host accounts', () => {
  const compose = validExporterCompose();
  compose.services['ssh-tunnel'].user = '0:0';
  assert.throws(
    () => validateExporterCompose(compose),
    /ssh-tunnel must run as a numeric non-root user/,
  );

  const rootPostgres = validExporterCompose();
  rootPostgres.services['postgres-exporter'].user = '0:0';
  assert.throws(
    () => validateExporterCompose(rootPostgres),
    /postgres-exporter must run as a numeric non-root user/,
  );

  const mismatchedRedis = validExporterCompose();
  mismatchedRedis.services['redis-exporter'].user = '1004:1004';
  assert.throws(
    () => validateExporterCompose(mismatchedRedis),
    /redis-exporter must use the Production host account/,
  );

  const mismatchedTunnelImage = validExporterCompose();
  assert.ok(mismatchedTunnelImage.services['ssh-tunnel'].build?.args);
  mismatchedTunnelImage.services[
    'ssh-tunnel'
  ].build.args.AIHUB_MONITORING_UID_GID = '1005:1005';
  assert.throws(
    () => validateExporterCompose(mismatchedTunnelImage),
    /ssh-tunnel image must create the monitoring host account/,
  );
});

void test('rejects a public listener, published port, or weakened container boundary', () => {
  const compose = validExporterCompose();
  compose.services['node-exporter'].command = [
    '--web.listen-address=0.0.0.0:9100',
  ];

  assert.throws(() => validateExporterCompose(compose), /private or loopback/);

  compose.services['node-exporter'].command = [
    '--web.listen-address=127.0.0.1:9100',
  ];
  compose.services['node-exporter'].privileged = true;
  assert.throws(
    () => validateExporterCompose(compose),
    /must not run as privileged/,
  );

  delete compose.services['node-exporter'].privileged;
  compose.services['node-exporter'].cap_add = ['SYS_ADMIN'];
  assert.throws(
    () => validateExporterCompose(compose),
    /must not add Linux capabilities/,
  );

  delete compose.services['node-exporter'].cap_add;
  compose.services['node-exporter'].ports = ['0.0.0.0:9100:9100'];
  assert.throws(
    () => validateExporterCompose(compose),
    /must not publish ports/,
  );

  delete compose.services['node-exporter'].ports;
  compose.services['node-exporter'].read_only = false;
  assert.throws(() => validateExporterCompose(compose), /read-only/);

  const invalidPort = validExporterCompose();
  invalidPort.services['node-exporter'].command = [
    '--web.listen-address=127.0.0.1:9101',
  ];
  assert.throws(() => validateExporterCompose(invalidPort), /port 9100/);

  const uncheckedService = validExporterCompose();
  uncheckedService.services.unreviewed = {};
  assert.throws(
    () => validateExporterCompose(uncheckedService),
    /unchecked service/,
  );

  const ungatedCadvisor = validExporterCompose();
  ungatedCadvisor.services.cadvisor.profiles = [];
  assert.throws(
    () => validateExporterCompose(ungatedCadvisor),
    /container-metrics profile/,
  );

  const writableSocket = validExporterCompose();
  assert.ok(writableSocket.services.cadvisor.volumes);
  writableSocket.services.cadvisor.volumes[0].read_only = false;
  assert.throws(
    () => validateExporterCompose(writableSocket),
    /socket mount must be read-only/,
  );

  const publicRedisExporter = validExporterCompose();
  publicRedisExporter.services['redis-exporter'].ports = ['9121:9121'];
  assert.throws(
    () => validateExporterCompose(publicRedisExporter),
    /redis-exporter must publish only on loopback/,
  );

  const sharedRedisExporter = validExporterCompose();
  sharedRedisExporter.services['redis-exporter'].environment = {
    REDIS_ADDR: 'redis://redis:6379',
  };
  assert.throws(
    () => validateExporterCompose(sharedRedisExporter),
    /target redis-production as aihub_exporter/,
  );

  const publicPrometheus = validExporterCompose();
  assert.ok(publicPrometheus.services['prometheus-aihub'].ports);
  /** @type {{host_ip?: string}} */ (
    publicPrometheus.services['prometheus-aihub'].ports[0]
  ).host_ip = '0.0.0.0';
  assert.throws(
    () => validateExporterCompose(publicPrometheus),
    /must publish only on loopback/,
  );

  const missingRedisNetwork = validExporterCompose();
  assert.ok(missingRedisNetwork.services['redis-exporter'].networks);
  missingRedisNetwork.services['redis-exporter'].networks = { monitoring: {} };
  assert.throws(
    () => validateExporterCompose(missingRedisNetwork),
    /AIHUB Redis network/,
  );

  const missingBudget = validExporterCompose();
  delete missingBudget.services['cadvisor'].mem_limit;
  assert.throws(() => validateExporterCompose(missingBudget), /memory limit/);

  const unboundedPrometheusStorage = validExporterCompose();
  assert.ok(unboundedPrometheusStorage.services['prometheus-aihub'].command);
  unboundedPrometheusStorage.services['prometheus-aihub'].command =
    unboundedPrometheusStorage.services['prometheus-aihub'].command.filter(
      (argument) => !argument.startsWith('--storage.tsdb.retention.size='),
    );
  assert.throws(
    () => validateExporterCompose(unboundedPrometheusStorage),
    /cap TSDB retention at 2GB/,
  );

  const shortSloWindow = validExporterCompose();
  assert.ok(shortSloWindow.services['prometheus-aihub'].command);
  shortSloWindow.services['prometheus-aihub'].command = shortSloWindow.services[
    'prometheus-aihub'
  ].command.map((argument) =>
    argument.startsWith('--storage.tsdb.retention.time=')
      ? '--storage.tsdb.retention.time=14d'
      : argument,
  );
  assert.throws(
    () => validateExporterCompose(shortSloWindow),
    /at least 31 days so the 30-day SLO window is measurable/,
  );

  const unpinnedPrometheusImage = validExporterCompose();
  unpinnedPrometheusImage.services['prometheus-aihub'].image =
    'prom/prometheus:v3.13.4';
  assert.throws(
    () => validateExporterCompose(unpinnedPrometheusImage),
    /private config and network/,
  );
});

void test('runs all config checks when each succeeds', () => {
  /** @type {Array<[string, string[]]>} */
  const executed = [];
  runMonitoringChecks((command, args) => {
    executed.push([command, args]);
    return {
      status: 0,
      error: null,
      stdout:
        executed.length === 1 ? JSON.stringify(validExporterCompose()) : '',
    };
  });
  assert.equal(executed.length, 5);
  assert.equal(
    executed[0][1][2],
    path.resolve(__dirname, '../../../ops/monitoring/.env.example'),
  );
  assert.equal(
    executed[0][1][6],
    path.resolve(__dirname, '../../../ops/monitoring/exporters.compose.yml'),
  );
});
