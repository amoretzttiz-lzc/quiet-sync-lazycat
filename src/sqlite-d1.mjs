// Native Node.js `node:sqlite` implementation of Cloudflare D1Database and Durable Object SqlStorage.

import { DatabaseSync } from "node:sqlite";

export function toSqlParam(v) {
  if (v === undefined || v === null) return null;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === "boolean") return v ? 1 : 0;
  return v;
}

export function fromSqlRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v instanceof Uint8Array) {
      out[k] = v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function openSqlite(filePath) {
  const db = new DatabaseSync(filePath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
  return db;
}

function hasMultipleStatements(sql) {
  // Strip single-line comments and string literals loosely to detect multi-statement DDL/cleanup batches.
  const stripped = sql
    .replace(/--[^\n]*/g, "")
    .replace(/'(?:''|[^'])*'/g, "''")
    .trim();
  const idx = stripped.indexOf(";");
  return idx !== -1 && idx < stripped.length - 1;
}

function execOne(db, sql, params) {
  const stmt = db.prepare(sql);
  const bound = params.map(toSqlParam);
  if (stmt.columns().length > 0) {
    return { rows: stmt.all(...bound).map(fromSqlRow), changes: 0 };
  }
  const res = stmt.run(...bound);
  return { rows: [], changes: Number(res.changes ?? 0) };
}

/** Implements Cloudflare Durable Object `ctx.storage.sql` (SqlStorage). */
export class NativeSqlStorage {
  constructor(db) {
    this.db = db;
  }

  exec(query, ...args) {
    let rows = [];
    if (args.length === 0 && hasMultipleStatements(query)) {
      this.db.exec(query);
    } else {
      rows = execOne(this.db, query, args).rows;
    }
    return {
      toArray() {
        return rows;
      },
      one() {
        if (rows.length === 0) throw new Error("SqlStorage.exec().one() returned no rows");
        return rows[0];
      },
      [Symbol.iterator]() {
        return rows[Symbol.iterator]();
      },
    };
  }
}

/** Implements Cloudflare `D1Database` backed by native SQLite. */
export class NativeD1Database {
  constructor(filePath) {
    this.db = openSqlite(filePath);
  }

  prepare(sql) {
    return this._makeStmt(sql, []);
  }

  _makeStmt(sql, params) {
    const db = this.db;
    return {
      _sql: sql,
      _params: params,
      bind(...args) {
        return {
          _sql: sql,
          _params: args,
          all: async () => {
            const { rows } = execOne(db, sql, args);
            return { results: rows, success: true, meta: { changes: 0 } };
          },
          first: async (col) => {
            const { rows } = execOne(db, sql, args);
            if (!rows.length) return null;
            return col !== undefined ? rows[0][col] ?? null : rows[0];
          },
          run: async () => {
            const { rows, changes } = execOne(db, sql, args);
            return { results: rows, success: true, meta: { changes } };
          },
        };
      },
      all: async () => {
        const { rows } = execOne(db, sql, params);
        return { results: rows, success: true, meta: { changes: 0 } };
      },
      first: async (col) => {
        const { rows } = execOne(db, sql, params);
        if (!rows.length) return null;
        return col !== undefined ? rows[0][col] ?? null : rows[0];
      },
      run: async () => {
        const { rows, changes } = execOne(db, sql, params);
        return { results: rows, success: true, meta: { changes } };
      },
    };
  }

  async batch(stmts) {
    const results = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const s of stmts) {
        const { rows, changes } = execOne(this.db, s._sql, s._params);
        results.push({ results: rows, success: true, meta: { changes } });
      }
      this.db.exec("COMMIT");
      return results;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  close() {
    this.db.close();
  }
}
