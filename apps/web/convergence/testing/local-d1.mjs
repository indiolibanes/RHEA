// A local stand-in for a Cloudflare D1 binding, on SQLite (node:sqlite), for isolated tests and capacity
// measurements. It reproduces the parts of the D1 Worker API the index uses (prepare/bind/first/all/run/raw,
// batch as one transaction) and enforces the documented limits that shape the design: 100 bound parameters per
// query, 100 KB per statement, 2 MB per row, and a per-invocation query budget (a batch counts once).
// It is not D1: there is no network, replication, billing or quota, and `rows_read` is not measured.
// Limits: https://developers.cloudflare.com/d1/platform/limits/
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const d1Limits = { parameters: 100, statementBytes: 100_000, rowBytes: 2_000_000, queriesFree: 50, queriesPaid: 1000 };

export class D1LimitError extends Error {}
// Thrown by `failAt` to stand in for a Worker or process dying at that point.
export class SimulatedCrash extends Error {}

export function localD1({ path = ':memory:', migrations, queriesPerInvocation = d1Limits.queriesFree } = {}) {
  const sqlite = new DatabaseSync(path);
  sqlite.exec('PRAGMA foreign_keys = ON');
  const metrics = { statements: 0, rowsWritten: 0, queries: 0, invocations: 0, maxBatchStatements: 0 };
  let invocationQueries = 0;
  let failAt = null;
  let readOnly = false;
  // After a simulated crash the "process" is gone: nothing more runs until a restart (revive).
  let dead = false;

  function check(sql, params) {
    if (Buffer.byteLength(sql) > d1Limits.statementBytes) throw new D1LimitError('statement too long');
    if (params.length > d1Limits.parameters) throw new D1LimitError('too many bound parameters: ' + params.length);
    for (const value of params) {
      if (typeof value === 'string' && Buffer.byteLength(value) > d1Limits.rowBytes) throw new D1LimitError('value too large');
    }
    if (readOnly && !/^\s*(SELECT|WITH|EXPLAIN)\b/i.test(sql)) throw new D1LimitError('read-only binding: ' + sql.split(/\s+/, 2).join(' '));
  }
  function count(sql) {
    if (dead) throw new SimulatedCrash('process is gone');
    metrics.statements++;
    if (failAt && --failAt.remaining === 0) {
      const point = failAt;
      failAt = null;
      dead = true;
      throw new SimulatedCrash('simulated crash before statement ' + point.at + ': ' + sql.slice(0, 40));
    }
  }
  function charge() {
    if (dead) throw new SimulatedCrash('process is gone');
    if (++invocationQueries > queriesPerInvocation) throw new D1LimitError('too many queries in one invocation');
    metrics.queries++;
  }
  const value = v => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v);

  function statement(sql, params = []) {
    const run = () => {
      check(sql, params);
      count(sql);
      const prepared = sqlite.prepare(sql);
      return prepared;
    };
    const self = {
      sql, params,
      bind: (...values) => statement(sql, values.map(value)),
      async first(column) {
        charge();
        const row = run().get(...params);
        return row === undefined ? null : column ? row[column] : { ...row };
      },
      async all() {
        charge();
        const results = run().all(...params).map(row => ({ ...row }));
        return { success: true, results, meta: { changes: 0, rows_read: null } };
      },
      async raw() {
        charge();
        return run().all(...params).map(row => Object.values(row));
      },
      async run() {
        charge();
        return execute();
      },
      execute,
    };
    function execute() {
      const prepared = run();
      if (/^\s*(SELECT|WITH|EXPLAIN)\b/i.test(sql)) return { success: true, results: prepared.all(...params).map(row => ({ ...row })), meta: { changes: 0 } };
      const result = prepared.run(...params);
      metrics.rowsWritten += Number(result.changes);
      // rows_written here is SQLite's change count: D1 also counts index entries, so real figures are higher.
      return { success: true, results: [], meta: { changes: Number(result.changes), rows_written: Number(result.changes),
        last_row_id: Number(result.lastInsertRowid), emulated: true } };
    }
    return self;
  }

  const db = {
    prepare: sql => statement(sql),
    // A batch runs as one transaction: all statements or none. It counts as one query against the invocation.
    async batch(statements) {
      charge();
      metrics.maxBatchStatements = Math.max(metrics.maxBatchStatements, statements.length);
      sqlite.exec('BEGIN');
      try {
        const results = statements.map(item => item.execute());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    async exec(sql) {
      charge();
      check(sql, []);
      sqlite.exec(sql);
    },
  };

  if (migrations) {
    for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
      sqlite.exec(readFileSync(join(migrations, file), 'utf8'));
    }
  }

  return {
    db,
    // The same database through a binding that only reads, for least-privilege checks of the view.
    reader: {
      prepare: sql => {
        if (!/^\s*(SELECT|WITH)\b/i.test(sql)) throw new D1LimitError('read-only binding: ' + sql.split(/\s+/, 2).join(' '));
        return statement(sql);
      },
      batch: () => { throw new D1LimitError('read-only binding: batch'); },
    },
    sqlite,
    metrics,
    // One Worker invocation: resets the query budget.
    invocation() {
      metrics.invocations++;
      invocationQueries = 0;
    },
    // The next n-th statement throws SimulatedCrash before running (a batch in progress rolls back).
    crashBefore(n) {
      failAt = { remaining: n, at: n };
    },
    // A new process on the same database.
    revive() {
      dead = false;
      invocationQueries = 0;
    },
    setReadOnly(flag) {
      readOnly = flag;
    },
    plan: (sql, ...params) => sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params.map(value)).map(row => row.detail),
    size() {
      const pages = sqlite.prepare('PRAGMA page_count').get().page_count;
      const pageSize = sqlite.prepare('PRAGMA page_size').get().page_size;
      return pages * pageSize;
    },
    close: () => sqlite.close(),
  };
}
