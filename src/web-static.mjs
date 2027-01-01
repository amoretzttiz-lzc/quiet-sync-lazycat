// Static serving for the offline self-hosted Quiet GPUI WASM Web Client (mirrors cloud/web/src/index.ts).

import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { createBrotliDecompress } from "node:zlib";

const APP_SECURITY = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' https: wss: http://localhost:* ws://localhost:* http://127.0.0.1:* ws://127.0.0.1:*; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://quiet.md https://*.googleusercontent.com; font-src 'self' data:; frame-src blob:; object-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".bin": "application/octet-stream",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

function safeResolve(root, relPath) {
  const clean = relPath.replace(/^\/+/, "");
  if (!clean || clean.includes("\0")) return null;
  const full = resolve(root, clean);
  const base = resolve(root);
  if (full !== base && !full.startsWith(base + sep)) return null;
  return full;
}

function sendFile(filePath, req, res, headers, brotliCompressed = false) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;

  const acceptBr = /\bbr\b/i.test(String(req.headers["accept-encoding"] || ""));
  res.statusCode = 200;
  for (const [k, v] of Object.entries(headers)) {
    res.setHeader(k, v);
  }

  if (brotliCompressed && acceptBr) {
    res.setHeader("Content-Encoding", "br");
    res.setHeader("Content-Length", String(st.size));
  } else if (!brotliCompressed) {
    res.setHeader("Content-Length", String(st.size));
  }

  if ((req.method || "GET").toUpperCase() === "HEAD") {
    res.end();
    return true;
  }

  const stream = createReadStream(filePath);
  if (brotliCompressed && !acceptBr) {
    const decomp = createBrotliDecompress();
    stream.on("error", (err) => res.destroy(err));
    decomp.on("error", (err) => res.destroy(err));
    stream.pipe(decomp).pipe(res);
  } else {
    stream.on("error", (err) => res.destroy(err));
    stream.pipe(res);
  }
  return true;
}

export function createWebHandler(webDir) {
  const hasWeb = Boolean(webDir && existsSync(resolve(webDir, "index.html")));
  if (!hasWeb) return null;

  return function tryServeWeb(nodeReq, nodeRes, pathname) {
    const method = (nodeReq.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return false;

    if (pathname === "/auth/environment") {
      const body = JSON.stringify({ environment: "prod" });
      nodeRes.statusCode = 200;
      nodeRes.setHeader("Content-Type", "application/json");
      nodeRes.setHeader("Cache-Control", "no-store");
      nodeRes.setHeader("X-Content-Type-Options", "nosniff");
      nodeRes.end(method === "HEAD" ? undefined : body);
      return true;
    }

    if (pathname === "/robots.txt") {
      const body = "User-agent: *\nDisallow: /\n";
      nodeRes.statusCode = 200;
      nodeRes.setHeader("Content-Type", "text/plain; charset=utf-8");
      nodeRes.end(method === "HEAD" ? undefined : body);
      return true;
    }

    if (pathname === "/" || pathname === "/app" || pathname === "/app/") {
      return sendFile(
        resolve(webDir, "index.html"),
        nodeReq,
        nodeRes,
        {
          ...APP_SECURITY,
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Quiet-Shell": "1",
        },
        false,
      );
    }

    if (pathname === "/sw.js") {
      return sendFile(
        resolve(webDir, "sw.js"),
        nodeReq,
        nodeRes,
        {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
        },
        false,
      );
    }

    if (pathname.startsWith("/a/")) {
      const filePath = safeResolve(webDir, pathname);
      if (!filePath) return false;
      const mime = MIME[extname(filePath).toLowerCase()] || "application/octet-stream";
      return sendFile(
        filePath,
        nodeReq,
        nodeRes,
        {
          "Content-Type": mime,
          "Cache-Control": "public, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
        },
        false,
      );
    }

    if (pathname.startsWith("/z/")) {
      const rawPath = safeResolve(webDir, `${pathname}.br`);
      if (!rawPath) return false;
      const origExt = extname(pathname).toLowerCase();
      const mime = MIME[origExt] || "application/octet-stream";
      return sendFile(
        rawPath,
        nodeReq,
        nodeRes,
        {
          "Content-Type": mime,
          "Cache-Control": "public, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
          Vary: "Accept-Encoding",
        },
        true,
      );
    }

    return false;
  };
}
