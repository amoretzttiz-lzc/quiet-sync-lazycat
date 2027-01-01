// Native local-filesystem implementation of Cloudflare R2Bucket (put, get, range, delete, list, multipart).

import { randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";

function safePath(root, key) {
  if (typeof key !== "string" || !key || key.includes("\0")) {
    throw new Error(`Invalid object key: ${String(key)}`);
  }
  const clean = key.replace(/^\/+/, "");
  const full = resolve(root, clean);
  const base = resolve(root);
  if (full !== base && !full.startsWith(base + sep)) {
    throw new Error(`Path traversal rejected for key: ${key}`);
  }
  return full;
}

async function toBuffer(value) {
  if (value === null || value === undefined) return Buffer.alloc(0);
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (typeof value.getReader === "function") {
    const reader = value.getReader();
    const chunks = [];
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  throw new Error("Unsupported R2 put value type");
}

function makeR2Object(key, filePath, fullSize, range) {
  const start = Math.max(0, range?.offset ?? 0);
  const length = range?.length !== undefined ? Math.max(0, Math.min(range.length, fullSize - start)) : Math.max(0, fullSize - start);
  const end = start + length - 1;

  const makeStream = () => {
    if (length <= 0) {
      return new ReadableStream({
        start(controller) {
          controller.close();
        },
      });
    }
    return Readable.toWeb(createReadStream(filePath, { start, end }));
  };

  let bodyStream = null;
  return {
    key,
    size: length,
    get body() {
      if (!bodyStream) bodyStream = makeStream();
      return bodyStream;
    },
    async arrayBuffer() {
      if (length <= 0) return new ArrayBuffer(0);
      const chunks = [];
      for await (const c of createReadStream(filePath, { start, end })) {
        chunks.push(c);
      }
      const buf = Buffer.concat(chunks);
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

export class NativeFsR2Bucket {
  constructor(dataDir) {
    this.objectsDir = join(dataDir, "objects");
    this.multipartDir = join(dataDir, "multipart");
    mkdirSync(this.objectsDir, { recursive: true });
    mkdirSync(this.multipartDir, { recursive: true });
  }

  async put(key, value) {
    const dest = safePath(this.objectsDir, key);
    mkdirSync(dirname(dest), { recursive: true });
    const buf = await toBuffer(value);
    const tmp = `${dest}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmp, buf);
    renameSync(tmp, dest);
    return { key, size: buf.length };
  }

  async get(key, opts) {
    const dest = safePath(this.objectsDir, key);
    let st;
    try {
      st = statSync(dest);
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    return makeR2Object(key, dest, st.size, opts?.range);
  }

  async delete(keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const key of list) {
      const dest = safePath(this.objectsDir, key);
      try {
        unlinkSync(dest);
      } catch (err) {
        if (err && err.code !== "ENOENT") throw err;
      }
    }
  }

  async list(opts = {}) {
    const prefix = opts.prefix ?? "";
    const limit = opts.limit ?? 1000;
    const found = [];

    const walk = (dir) => {
      if (!existsSync(dir)) return;
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (found.length >= limit) return;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full);
        } else if (ent.isFile() && !ent.name.includes(".tmp.")) {
          const rel = relative(this.objectsDir, full).split(sep).join("/");
          if (!prefix || rel.startsWith(prefix)) {
            const st = statSync(full);
            found.push({ key: rel, size: st.size, uploaded: new Date(st.mtimeMs) });
          }
        }
      }
    };

    // Start walking from the deepest directory implied by prefix if possible.
    const prefixDir = prefix.includes("/") ? safePath(this.objectsDir, prefix.slice(0, prefix.lastIndexOf("/"))) : this.objectsDir;
    walk(prefixDir);
    return { objects: found, truncated: false };
  }

  async createMultipartUpload(key) {
    const uploadId = randomUUID();
    const dir = safePath(this.multipartDir, uploadId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ key, created: Date.now() }));
    return this._multipartHandle(key, uploadId);
  }

  resumeMultipartUpload(key, uploadId) {
    return this._multipartHandle(key, uploadId);
  }

  _multipartHandle(key, uploadId) {
    const dir = safePath(this.multipartDir, uploadId);
    const objectsDir = this.objectsDir;
    return {
      key,
      uploadId,
      async uploadPart(partNumber, value) {
        if (!existsSync(dir)) throw new Error(`Multipart upload ${uploadId} not found`);
        const buf = await toBuffer(value);
        const partFile = join(dir, `part-${String(partNumber).padStart(6, "0")}`);
        writeFileSync(partFile, buf);
        return { partNumber, etag: `p${partNumber}-${buf.length}` };
      },
      async complete(parts) {
        if (!existsSync(dir)) throw new Error(`Multipart upload ${uploadId} not found`);
        const dest = safePath(objectsDir, key);
        mkdirSync(dirname(dest), { recursive: true });
        const tmp = `${dest}.tmp.${process.pid}.${randomUUID()}`;
        const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
        await new Promise((resolveDone, rejectDone) => {
          const out = createWriteStream(tmp);
          out.on("error", rejectDone);
          out.on("finish", resolveDone);
          try {
            for (const p of sorted) {
              const partFile = join(dir, `part-${String(p.partNumber).padStart(6, "0")}`);
              out.write(readFileSync(partFile));
            }
            out.end();
          } catch (err) {
            out.destroy(err);
          }
        });
        renameSync(tmp, dest);
        rmSync(dir, { recursive: true, force: true });
        const st = statSync(dest);
        return { key, size: st.size };
      },
      async abort() {
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }
}
