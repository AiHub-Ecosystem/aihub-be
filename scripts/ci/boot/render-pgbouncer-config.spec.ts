import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { REQUEST_POSTGRES_TIMEOUTS } from '@/common/postgres/postgres-pool-timeouts';
import {
  CI_PGBOUNCER,
  connectQueryTimeouts,
  renderCiPgBouncerConfig,
} from './render-pgbouncer-config';

const TEMPLATE = readFileSync(
  join(__dirname, '../../../ops/vault/templates/pgbouncer.ini.ctmpl'),
  'utf8',
);
const WORKFLOW = readFileSync(
  join(__dirname, '../../../.github/workflows/ci.yml'),
  'utf8',
);

describe('CI PgBouncer configuration renderer', () => {
  it('renders the production template and keeps its connect_query verbatim', () => {
    const config = renderCiPgBouncerConfig(TEMPLATE);
    const connectQuery = /connect_query='([^']*)'/.exec(TEMPLATE)?.[1];

    expect(connectQuery).toBeDefined();
    expect(config).toContain(`connect_query='${connectQuery}'`);
    expect(config).not.toContain('{{');
  });

  it('renders the CI alias and the template settings the lane runs', () => {
    const config = renderCiPgBouncerConfig(TEMPLATE);

    expect(config).toContain('[databases]');
    expect(config).toContain('[pgbouncer]');
    expect(config).toContain('pool_mode = transaction');
    expect(config).toContain('max_prepared_statements = 100');
    expect(config).toContain('query_wait_timeout = 0.25');
    expect(config).toContain(
      `${CI_PGBOUNCER.alias} = host=${CI_PGBOUNCER.databaseHost}`,
    );
    expect(config).toContain(`listen_port = ${CI_PGBOUNCER.listenPort}`);
  });

  it('reads the timeouts the connect_query sets', () => {
    expect(connectQueryTimeouts(TEMPLATE)).toEqual({
      statement: 4000,
      lock: 1000,
      idleTransaction: 10000,
    });
  });

  it('keeps PgBouncer request timeouts equal to the direct pool policy', () => {
    expect(connectQueryTimeouts(TEMPLATE)).toEqual({
      statement: REQUEST_POSTGRES_TIMEOUTS.statement_timeout,
      lock: REQUEST_POSTGRES_TIMEOUTS.lock_timeout,
      idleTransaction:
        REQUEST_POSTGRES_TIMEOUTS.idle_in_transaction_session_timeout,
    });
  });

  it('refuses a template whose connect_query lost a timeout', () => {
    const template = TEMPLATE.replace(
      ',set_config($$lock_timeout$$,$$1000$$,false)',
      '',
    );

    expect(() => connectQueryTimeouts(template)).toThrow(/lock_timeout/);
  });

  it('refuses a template with a value the probe cannot compare', () => {
    const template = TEMPLATE.replace(
      'set_config($$statement_timeout$$,$$4000$$,false)',
      'set_config($$statement_timeout$$,$$4s$$,false)',
    );

    expect(() => connectQueryTimeouts(template)).toThrow(/statement_timeout/);
  });

  it('refuses a template expression it does not fill', () => {
    const template = TEMPLATE.replace(
      'listen_addr = 0.0.0.0',
      'listen_addr = {{ .Data.data.listen_addr }}',
    );

    expect(() => renderCiPgBouncerConfig(template)).toThrow(
      /unsupported template expression/,
    );
  });

  it('runs the production Vault Agent template probe in the database lane (#2143)', () => {
    expect(WORKFLOW).toContain('pgbouncer-vault-probe.mjs');
    expect(WORKFLOW).toContain("if: matrix.shard == 'rest'");
    expect(WORKFLOW).not.toContain('render-pgbouncer-config.ts');
    expect(WORKFLOW).not.toMatch(
      /ALTER ROLE [^;]*statement_timeout|ALTER ROLE [^;]*lock_timeout/,
    );
  });
});
