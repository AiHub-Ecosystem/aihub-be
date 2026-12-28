// Loaded only in the runner subprocess. Keep PostgreSQL responsible for
// durability, but intercept what the runner sees at the acknowledgement boundary.
const pg = require('pg');
const fault = process.argv[2];
const disconnect = Object.assign(
  new Error('postgres://fake:secret-canary@example.invalid/db SQL-CANARY'),
  { code: 'ECONNRESET' },
);

pg.Client = class FaultClient extends pg.Client {
  /** @param {string} sql @param {unknown[]} [values] @returns {Promise<import('pg').QueryResult>} */
  async query(sql, values) {
    if (sql === 'COMMIT' && fault === 'before-commit') {
      await super.end();
      this.emit('error', disconnect);
      throw disconnect;
    }
    if (sql === 'ROLLBACK' && fault === 'rollback') {
      this.emit('error', disconnect);
      throw disconnect;
    }
    const result = await super.query(sql, values);
    if (sql === 'COMMIT' && fault === 'after-commit') {
      await super.end();
      throw disconnect;
    }
    if (sql.includes('pg_try_advisory_lock') && fault === 'idle') {
      // #951 replaced the idle pool with a single long-lived Client.
      setImmediate(() => this.emit('error', disconnect));
    }
    return result;
  }

  /** @returns {Promise<void>} */
  async end() {
    await super.end();
    if (fault === 'close' || fault === 'rollback') throw disconnect;
  }
};
