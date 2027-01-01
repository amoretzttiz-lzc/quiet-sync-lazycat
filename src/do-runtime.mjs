// Native Durable Object runtime (SQLite storage, KV, alarms, concurrency lock, WebSocket Hibernation bridge).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { NativeSqlStorage, openSqlite } from "./sqlite-d1.mjs";

const MAX_TIMEOUT_MS = 2_147_483_647;

export class CfWebSocketRequestResponsePair {
  constructor(request, response) {
    this.request = request;
    this.response = response;
  }
}

export class CfServerWebSocket {
  constructor() {
    this.readyState = 1; // OPEN
    this._realWs = null;
    this._pending = [];
    this._pendingClose = null;
    this._tags = [];
    this._onDetach = null;
  }

  send(data) {
    if (this.readyState !== 1) throw new Error("WebSocket is not open");
    const payload = data instanceof ArrayBuffer ? Buffer.from(data) : ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : String(data);
    const isBinary = typeof data !== "string";
    if (this._realWs) {
      if (this._realWs.readyState === 1) {
        this._realWs.send(payload, { binary: isBinary });
      }
    } else {
      this._pending.push({ payload, isBinary });
    }
  }

  close(code = 1000, reason = "") {
    if (this.readyState >= 2) return;
    this.readyState = 2; // CLOSING
    if (this._realWs) {
      try {
        this._realWs.close(code, reason);
      } catch {
        try {
          this._realWs.terminate();
        } catch {
          // ignore
        }
      }
    } else {
      this._pendingClose = { code, reason };
    }
    if (this._onDetach) this._onDetach();
  }

  _attachReal(realWs, instance, getAutoResponse, onClose) {
    this._realWs = realWs;
    for (const msg of this._pending) {
      if (realWs.readyState === 1) {
        realWs.send(msg.payload, { binary: msg.isBinary });
      }
    }
    this._pending = [];

    if (this._pendingClose) {
      const { code, reason } = this._pendingClose;
      this._pendingClose = null;
      try {
        realWs.close(code, reason);
      } catch {
        realWs.terminate();
      }
      return;
    }

    realWs.on("message", (raw, isBinary) => {
      try {
        if (!isBinary) {
          const text = raw.toString("utf8");
          const auto = getAutoResponse();
          if (auto && text === auto.request) {
            if (realWs.readyState === 1) realWs.send(auto.response);
            return;
          }
          if (typeof instance.webSocketMessage === "function") {
            Promise.resolve(instance.webSocketMessage(this, text)).catch((err) => {
              console.error("webSocketMessage error:", err);
            });
          }
        } else {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          if (typeof instance.webSocketMessage === "function") {
            Promise.resolve(instance.webSocketMessage(this, ab)).catch((err) => {
              console.error("webSocketMessage binary error:", err);
            });
          }
        }
      } catch (err) {
        console.error("WS message dispatch error:", err);
      }
    });

    realWs.on("close", (code, reasonBuf) => {
      this.readyState = 3; // CLOSED
      onClose();
      if (typeof instance.webSocketClose === "function") {
        Promise.resolve(instance.webSocketClose(this, code, reasonBuf?.toString("utf8") ?? "")).catch((err) => {
          console.error("webSocketClose error:", err);
        });
      }
    });

    realWs.on("error", () => {
      this.readyState = 3;
      onClose();
    });
  }
}

export class CfClientWebSocket {
  constructor(serverSocket) {
    this._serverSocket = serverSocket;
  }
}

export class CfWebSocketPair {
  constructor() {
    const server = new CfServerWebSocket();
    const client = new CfClientWebSocket(server);
    this[0] = client;
    this[1] = server;
  }
}

function safeFileId(name) {
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 32);
  const slug = name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32) || "obj";
  return `${slug}-${hash}`;
}

class NativeDurableObjectState {
  constructor(id, dbPath) {
    this.id = id;
    this._dbPath = dbPath;
    this._db = openSqlite(dbPath);
    this._initInternalTables();
    this._sql = new NativeSqlStorage(this._db);
    this._lock = Promise.resolve();
    this._alarmTimer = null;
    this._instance = null;
    this._sockets = new Map(); // CfServerWebSocket -> { tags: string[] }
    this._autoResponse = null;
    this._waitTasks = new Set();

    const self = this;
    this.storage = {
      sql: this._sql,
      async get(key) {
        const row = self._db.prepare("SELECT v FROM _do_kv WHERE k = ?").get(String(key));
        return row ? JSON.parse(row.v) : undefined;
      },
      async put(key, value) {
        self._db.prepare("INSERT OR REPLACE INTO _do_kv (k, v) VALUES (?, ?)").run(String(key), JSON.stringify(value));
      },
      async delete(key) {
        const res = self._db.prepare("DELETE FROM _do_kv WHERE k = ?").run(String(key));
        return Number(res.changes ?? 0) > 0;
      },
      transactionSync(fn) {
        self._db.exec("BEGIN IMMEDIATE");
        try {
          const r = fn();
          self._db.exec("COMMIT");
          return r;
        } catch (err) {
          try {
            self._db.exec("ROLLBACK");
          } catch {
            // ignore
          }
          throw err;
        }
      },
      async getAlarm() {
        const row = self._db.prepare("SELECT v FROM _do_meta WHERE k = 'alarm'").get();
        return row ? Number(row.v) : null;
      },
      async setAlarm(scheduledTime) {
        const at = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
        self._db.prepare("INSERT OR REPLACE INTO _do_meta (k, v) VALUES ('alarm', ?)").run(String(at));
        self._armTimer(at);
      },
      async deleteAlarm() {
        self._db.prepare("DELETE FROM _do_meta WHERE k = 'alarm'").run();
        if (self._alarmTimer) {
          clearTimeout(self._alarmTimer);
          self._alarmTimer = null;
        }
      },
      async deleteAll() {
        await this.deleteAlarm();
        const tables = self._db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('_do_kv', '_do_meta')")
          .all();
        for (const t of tables) {
          const qname = `"${String(t.name).replace(/"/g, '""')}"`;
          self._db.exec(`DROP TABLE IF EXISTS ${qname}`);
        }
        self._db.exec("DELETE FROM _do_kv; DELETE FROM _do_meta;");
      },
    };
  }

  _initInternalTables() {
    this._db.exec(`
      CREATE TABLE IF NOT EXISTS _do_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS _do_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
  }

  _bindInstance(instance) {
    this._instance = instance;
    // Re-arm persisted alarm on load.
    const row = this._db.prepare("SELECT v FROM _do_meta WHERE k = 'alarm'").get();
    if (row) this._armTimer(Number(row.v));
  }

  _armTimer(at) {
    if (this._alarmTimer) {
      clearTimeout(this._alarmTimer);
      this._alarmTimer = null;
    }
    const delay = Math.max(0, at - Date.now());
    const clamped = Math.min(delay, MAX_TIMEOUT_MS);
    this._alarmTimer = setTimeout(() => {
      this._alarmTimer = null;
      const row = this._db.prepare("SELECT v FROM _do_meta WHERE k = 'alarm'").get();
      if (!row) return;
      const due = Number(row.v);
      if (due > Date.now() + 50) {
        this._armTimer(due);
        return;
      }
      this._db.prepare("DELETE FROM _do_meta WHERE k = 'alarm'").run();
      if (this._instance && typeof this._instance.alarm === "function") {
        Promise.resolve(this._instance.alarm()).catch((err) => {
          console.error(`DO alarm error (${this.id.name}):`, err);
        });
      }
    }, clamped);
    if (typeof this._alarmTimer.unref === "function") this._alarmTimer.unref();
  }

  blockConcurrencyWhile(fn) {
    const run = this._lock.then(() => fn());
    this._lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  waitUntil(promise) {
    const p = Promise.resolve(promise).catch((err) => {
      console.error(`DO waitUntil error (${this.id.name}):`, err);
    });
    this._waitTasks.add(p);
    p.finally(() => this._waitTasks.delete(p));
  }

  setWebSocketAutoResponse(pair) {
    this._autoResponse = pair;
  }

  acceptWebSocket(ws, tags = []) {
    ws._tags = [...tags];
    ws._ctx = this;
    ws._instance = this._instance;
    ws._onDetach = () => {
      this._sockets.delete(ws);
    };
    this._sockets.set(ws, { tags: [...tags] });
  }

  getWebSockets(tag) {
    const all = [...this._sockets.keys()];
    if (!tag) return all;
    return all.filter((ws) => (this._sockets.get(ws)?.tags ?? []).includes(tag));
  }

  getTags(ws) {
    return this._sockets.get(ws)?.tags ?? ws._tags ?? [];
  }

  attachRealWebSocket(clientWs, realWs) {
    const serverWs = clientWs._serverSocket;
    serverWs._attachReal(
      realWs,
      this._instance,
      () => this._autoResponse,
      () => {
        this._sockets.delete(serverWs);
      },
    );
  }

  close() {
    if (this._alarmTimer) {
      clearTimeout(this._alarmTimer);
      this._alarmTimer = null;
    }
    for (const ws of [...this._sockets.keys()]) {
      try {
        ws.close(1001, "server shutting down");
      } catch {
        // ignore
      }
    }
    this._sockets.clear();
    try {
      this._db.close();
    } catch {
      // ignore
    }
  }
}

export class NativeDurableObjectNamespace {
  constructor(className, Cls, dataDir, getEnv) {
    this.className = className;
    this.Cls = Cls;
    this.dir = join(dataDir, "do", className);
    this.getEnv = getEnv;
    this.instances = new Map();
    mkdirSync(this.dir, { recursive: true });
  }

  idFromName(name) {
    const s = String(name);
    return {
      name: s,
      toString() {
        return s;
      },
    };
  }

  get(id) {
    const key = typeof id === "string" ? id : id.name ?? id.toString();
    let entry = this.instances.get(key);
    if (!entry) {
      const dbPath = join(this.dir, `${safeFileId(key)}.sqlite`);
      const ctx = new NativeDurableObjectState({ name: key, toString: () => key }, dbPath);
      const instance = new this.Cls(ctx, this.getEnv());
      ctx._bindInstance(instance);
      entry = { ctx, instance };
      this.instances.set(key, entry);
    }

    const { instance } = entry;
    // Cloudflare DO stubs expose all methods as async RPC calls returning Promises.
    return new Proxy(instance, {
      get(target, prop, receiver) {
        const val = Reflect.get(target, prop, receiver);
        if (typeof val === "function") {
          return (...args) => Promise.resolve().then(() => val.apply(target, args));
        }
        return val;
      },
    });
  }

  /** Restore any persisted alarms across existing DO SQLite files on startup. */
  restoreAlarms() {
    if (!existsSync(this.dir)) return;
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith(".sqlite")) continue;
      const dbPath = join(this.dir, f);
      let db;
      try {
        db = openSqlite(dbPath);
        const alarm = db.prepare("SELECT v FROM _do_meta WHERE k = 'alarm'").get();
        if (!alarm) continue;
        // Look up stored user id in meta table if present (Account DO stores user in `meta`).
        let name = f.replace(/\.sqlite$/, "");
        try {
          const u = db.prepare("SELECT v FROM meta WHERE k = 'user'").get();
          if (u?.v) name = String(u.v);
        } catch {
          // Limiter / Library may not have user meta
        }
        db.close();
        db = null;
        if (safeFileId(name) === f.replace(/\.sqlite$/, "")) {
          this.get(this.idFromName(name));
        }
      } catch {
        // ignore unreadable/uninitialized files
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore
          }
        }
      }
    }
  }

  closeAll() {
    for (const { ctx } of this.instances.values()) {
      ctx.close();
    }
    this.instances.clear();
  }
}
