// Native Node.js HTTP + WebSocket host for Quiet's upstream self-hosted sync server (`worker.mjs`).
// Zero Cloudflare runtime dependencies: SQLite via `node:sqlite`, blobs on local filesystem, WS via `ws`.

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import {
  CfWebSocketPair,
  CfWebSocketRequestResponsePair,
  NativeDurableObjectNamespace,
} from "./do-runtime.mjs";
import { NativeFsR2Bucket } from "./fs-r2.mjs";
import { NativeD1Database } from "./sqlite-d1.mjs";
import { createWebHandler } from "./web-static.mjs";

const MAX_BODY_BYTES = 34 * 1024 * 1024; // 32 MiB + framing headroom

// Install Cloudflare Web API globals required by upstream worker.js BEFORE importing worker.mjs.
function installGlobals() {
  if (!globalThis.WebSocketPair) {
    globalThis.WebSocketPair = CfWebSocketPair;
  }
  if (!globalThis.WebSocketRequestResponsePair) {
    globalThis.WebSocketRequestResponsePair = CfWebSocketRequestResponsePair;
  }
  if (!globalThis.FixedLengthStream) {
    globalThis.FixedLengthStream = class FixedLengthStream extends TransformStream {
      constructor(_expectedLength) {
        super();
      }
    };
  }
  if (!globalThis.__QUIET_COMPAT_RESPONSE__) {
    const NativeResponse = globalThis.Response;
    class CompatResponse extends NativeResponse {
      constructor(body, init) {
        if (init && init.status === 101 && init.webSocket) {
          super(null, { status: 200, headers: init.headers });
          this._wsStatus = 101;
          this.webSocket = init.webSocket;
          return;
        }
        super(body, init);
      }
      get status() {
        return this._wsStatus ?? super.status;
      }
    }
    globalThis.Response = CompatResponse;
    globalThis.__QUIET_COMPAT_RESPONSE__ = true;
  }
}

function generateQuietKey() {
  // Base32 lowercase alphabet matching Quiet's `qk_` + 52 base32 chars (260 bits).
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const bytes = randomBytes(52);
  let out = "qk_";
  for (let i = 0; i < 52; i++) {
    out += alphabet[bytes[i] & 31];
  }
  return out;
}

function ensureQuietKey(dataDir, envKey) {
  const fromEnv = (envKey ?? "").trim();
  if (fromEnv.length >= 16) return { key: fromEnv, source: "env" };
  const keyFile = join(dataDir, "quiet-key");
  if (existsSync(keyFile)) {
    const stored = readFileSync(keyFile, "utf8").trim();
    if (stored.length >= 16) return { key: stored, source: "file", keyFile };
  }
  const fresh = generateQuietKey();
  writeFileSync(keyFile, `${fresh}\n`, { mode: 0o600 });
  try {
    chmodSync(keyFile, 0o600);
  } catch {
    // ignore on filesystems that don't support chmod
  }
  return { key: fresh, source: "generated", keyFile };
}

function readNodeBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        const err = new Error("Payload too large");
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function buildFetchHeaders(nodeReq) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(nodeReq.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }
  if (!headers.has("cf-connecting-ip")) {
    const xff = nodeReq.headers["x-forwarded-for"];
    const firstIp = typeof xff === "string" ? xff.split(",")[0].trim() : nodeReq.socket?.remoteAddress || "127.0.0.1";
    headers.set("cf-connecting-ip", firstIp);
  }
  return headers;
}

function buildRequestUrl(nodeReq, publicApi) {
  const rawUrl = nodeReq.url || "/";
  if (publicApi) {
    const origin = publicApi.replace(/\/+$/, "");
    return `${origin}${rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`}`;
  }
  const proto = String(nodeReq.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
  const host = String(nodeReq.headers["x-forwarded-host"] || nodeReq.headers.host || "127.0.0.1:8787").split(",")[0].trim();
  return `${proto}://${host}${rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`}`;
}

export async function createQuietSyncServer(options = {}) {
  installGlobals();

  const dataDir = options.dataDir || process.env.DATA_DIR || "/data";
  const host = options.host || process.env.HOST || "0.0.0.0";
  const port = options.port !== undefined ? Number(options.port) : Number(process.env.PORT || 8787);
  const publicApi = (options.publicApi ?? process.env.PUBLIC_API ?? "").trim().replace(/\/+$/, "");
  const allowedOrigins = (options.allowedOrigins ?? process.env.ALLOWED_ORIGINS ?? "https://app.quiet.md").trim();
  const serverVersion = options.serverVersion || process.env.SERVER_VERSION || "0.2.20-lzc";
  const quotaBytes = String(options.quotaBytes || process.env.QUOTA_BYTES || 100 * 1024 ** 3);
  const e2eeMode = (options.e2ee ?? process.env.E2EE ?? "opt-in").trim();
  const workerPath = options.workerPath || join(import.meta.dirname, "worker.mjs");
  const webDir = options.webDir !== undefined ? options.webDir : process.env.WEB_DIR || join(import.meta.dirname, "web");
  const tryServeWeb = createWebHandler(webDir);

  mkdirSync(dataDir, { recursive: true });
  const keyInfo = ensureQuietKey(dataDir, options.quietKey ?? process.env.QUIET_KEY);

  const workerMod = await import(pathToFileURL(workerPath).href);
  const worker = workerMod.default;
  const { Account, Blobs, Library, Limiter } = workerMod;

  const db = new NativeD1Database(join(dataDir, "quiet-sync.sqlite"));
  const objects = new NativeFsR2Bucket(dataDir);

  let env;
  const getEnv = () => env;
  const ACCOUNT = new NativeDurableObjectNamespace("Account", Account, dataDir, getEnv);
  const LIBRARY = new NativeDurableObjectNamespace("Library", Library, dataDir, getEnv);
  const LIMITER = new NativeDurableObjectNamespace("Limiter", Limiter, dataDir, getEnv);
  const BLOBS = new NativeDurableObjectNamespace("Blobs", Blobs, dataDir, getEnv);

  env = {
    DB: db,
    OBJECTS: objects,
    ACCOUNT,
    LIBRARY,
    LIMITER,
    BLOBS,
    MODE: "selfhost",
    QUIET_KEY: keyInfo.key,
    QUOTA_BYTES: quotaBytes,
    ALLOWED_ORIGINS: allowedOrigins,
    SERVER_VERSION: serverVersion,
    LOCATION_HINT: options.locationHint || process.env.LOCATION_HINT || "lazycat-local",
    E2EE: e2eeMode,
    PUBLIC_API: publicApi,
    ENVIRONMENT: "prod",
    GOOGLE_CLIENT_IDS: "",
  };

  ACCOUNT.restoreAlarms();
  LIMITER.restoreAlarms();

  const waitTasks = new Set();
  const makeCtx = () => ({
    waitUntil(promise) {
      const p = Promise.resolve(promise).catch((err) => {
        console.error("waitUntil error:", err);
      });
      waitTasks.add(p);
      p.finally(() => waitTasks.delete(p));
    },
    passThroughOnException() {},
  });

  // Hourly maintenance job (mirrors Cloudflare Cron trigger).
  const hourlyTimer = setInterval(() => {
    Promise.resolve(worker.scheduled?.({}, env, makeCtx())).catch((err) => {
      console.error("scheduled maintenance error:", err);
    });
  }, 3_600_000);
  if (typeof hourlyTimer.unref === "function") hourlyTimer.unref();

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols(protocols, req) {
      const wanted = req._quietWsProtocol;
      if (wanted && protocols.has(wanted)) return wanted;
      return false;
    },
  });

  const server = http.createServer(async (nodeReq, nodeRes) => {
    try {
      const method = (nodeReq.method || "GET").toUpperCase();
      const rawUrl = nodeReq.url || "/";
      const parsedPath = new URL(rawUrl, "http://localhost").pathname;

      // Serve offline GPUI WASM Web Client at `/`, `/a/*`, `/z/*`, `/sw.js` when bundled.
      if (tryServeWeb && tryServeWeb(nodeReq, nodeRes, parsedPath)) {
        return;
      }

      // Keep upstream selfhost server info & key-entry page reachable at `/server`.
      const effectiveReq =
        parsedPath === "/server" || parsedPath === "/server/"
          ? Object.assign(Object.create(nodeReq), { url: rawUrl.replace(/^\/server\/?/, "/") || "/" })
          : nodeReq;

      const url = buildRequestUrl(effectiveReq, publicApi);
      const headers = buildFetchHeaders(nodeReq);

      let body;
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        const buf = await readNodeBody(nodeReq);
        if (buf.length > 0) body = buf;
      }

      const fetchReq = new Request(url, { method, headers, body });
      const res = await worker.fetch(fetchReq, env, makeCtx());

      nodeRes.statusCode = res.status;
      res.headers.forEach((value, key) => {
        nodeRes.setHeader(key, value);
      });

      if (!res.body || method === "HEAD") {
        nodeRes.end();
        return;
      }

      const nodeStream = Readable.fromWeb(res.body);
      nodeStream.on("error", (err) => {
        if (!nodeRes.headersSent) {
          nodeRes.statusCode = 500;
        }
        nodeRes.destroy(err);
      });
      nodeStream.pipe(nodeRes);
    } catch (err) {
      const code = err?.statusCode === 413 ? 413 : 500;
      if (!nodeRes.headersSent) {
        nodeRes.statusCode = code;
        nodeRes.setHeader("Content-Type", "application/json");
      }
      nodeRes.end(JSON.stringify({ error: code === 413 ? "too_large" : "internal", message: err?.message || "internal error" }));
    }
  });

  server.on("upgrade", async (nodeReq, socket, head) => {
    try {
      const url = buildRequestUrl(nodeReq, publicApi);
      const headers = buildFetchHeaders(nodeReq);
      const fetchReq = new Request(url, { method: "GET", headers });
      const res = await worker.fetch(fetchReq, env, makeCtx());

      if (res.status !== 101 || !res.webSocket) {
        const text = await res.text().catch(() => "");
        const statusText = http.STATUS_CODES[res.status] || "Error";
        const rawHeaders = [`HTTP/1.1 ${res.status} ${statusText}`];
        res.headers.forEach((v, k) => rawHeaders.push(`${k}: ${v}`));
        rawHeaders.push(`Content-Length: ${Buffer.byteLength(text)}`, "Connection: close", "", text);
        socket.write(rawHeaders.join("\r\n"));
        socket.destroy();
        return;
      }

      const proto = res.headers.get("sec-websocket-protocol");
      if (proto) nodeReq._quietWsProtocol = proto;

      wss.handleUpgrade(nodeReq, socket, head, (realWs) => {
        const clientWs = res.webSocket;
        const doCtx = clientWs._serverSocket._ctx;
        doCtx.attachRealWebSocket(clientWs, realWs);
      });
    } catch (err) {
      console.error("WS upgrade error:", err);
      socket.write("HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n");
      socket.destroy();
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  async function close() {
    clearInterval(hourlyTimer);
    await Promise.allSettled([...waitTasks]);
    ACCOUNT.closeAll();
    LIBRARY.closeAll();
    LIMITER.closeAll();
    BLOBS.closeAll();
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => wss.close(() => resolve()));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    db.close();
  }

  return { server, port: actualPort, env, keySource: keyInfo.source, keyFile: keyInfo.keyFile ?? null, close };
}

// Run as standalone daemon when invoked directly.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const instance = await createQuietSyncServer();
  console.log(
    `[quiet-sync] listening on http://${process.env.HOST || "0.0.0.0"}:${instance.port}` +
      ` (version=${instance.env.SERVER_VERSION}, key=${instance.keySource}${instance.keyFile ? `:${instance.keyFile}` : ""}, data=${process.env.DATA_DIR || "/data"})`,
  );

  const shutdown = async (signal) => {
    console.log(`[quiet-sync] received ${signal}, shutting down...`);
    await instance.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}
