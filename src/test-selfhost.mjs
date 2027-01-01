// End-to-end protocol, WebSocket, CORS, object storage, commit/pull, export, and restart persistence test
// for our native Node + SQLite + FS Quiet sync server.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import WebSocket from "../content/app/node_modules/ws/index.js";
import { createQuietSyncServer } from "../content/app/server.mjs";

function sha1hex(buf) {
  return createHash("sha1").update(buf).digest("hex");
}

function objectSha(kind, bytes) {
  const raw = Buffer.from(bytes);
  const prefix = Buffer.from(`${kind} ${raw.length}\0`, "utf8");
  return sha1hex(Buffer.concat([prefix, raw]));
}

const tempDir = mkdtempSync(join(tmpdir(), "quiet-sync-test-"));
const TEST_KEY = "qk_test_local_native_sync_key_0123456789abcdef";

async function run() {
  let srv = await createQuietSyncServer({
    dataDir: tempDir,
    host: "127.0.0.1",
    port: 0,
    quietKey: TEST_KEY,
    allowedOrigins: "https://app.quiet.md",
    publicApi: "https://quiet-sync.lazycat1012.heiyu.space",
  });
  let base = `http://127.0.0.1:${srv.port}`;

  try {
    // 1. /v1/status & home HTML
    const stRes = await fetch(`${base}/v1/status`);
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.ok, true);
    assert.equal(st.mode, "selfhost");
    assert.equal(st.protocol, 4);
    assert.equal(st.server.key, "set");
    assert.equal(st.server.storage, "r2");
    console.log("PASS 1: /v1/status =", JSON.stringify(st));

    const homeRes = await fetch(`${base}/server`, { headers: { "Accept-Language": "zh-CN" } });
    assert.equal(homeRes.status, 200);
    const homeHtml = await homeRes.text();
    assert.match(homeHtml, /https:\/\/quiet-sync\.lazycat1012\.heiyu\.space/);
    console.log("PASS 2: /server page renders public URL");

    // 2. CORS preflight for app.quiet.md vs disallowed origin
    const preOk = await fetch(`${base}/v1/status`, {
      method: "OPTIONS",
      headers: { Origin: "https://app.quiet.md" },
    });
    assert.equal(preOk.status, 204);
    assert.equal(preOk.headers.get("access-control-allow-origin"), "https://app.quiet.md");

    const preBad = await fetch(`${base}/v1/status`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(preBad.status, 403);
    console.log("PASS 3: CORS preflight enforces ALLOWED_ORIGINS");

    // 3. Pair device 1 with server key (bad key fails with 401)
    const badPair = await fetch(`${base}/v1/auth/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Quiet-Protocol": "4", "Quiet-App": "0.2.20/linux" },
      body: JSON.stringify({ secret: "qk_wrong_key_0000000000000000", device_id: "dev-1", device_name: "Test Linux", platform: "linux" }),
    });
    assert.equal(badPair.status, 401);

    const pairRes = await fetch(`${base}/v1/auth/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Quiet-Protocol": "4", "Quiet-App": "0.2.20/linux" },
      body: JSON.stringify({ secret: TEST_KEY, device_id: "dev-1", device_name: "Test Linux", platform: "linux" }),
    });
    assert.equal(pairRes.status, 200);
    const { token: tok1 } = await pairRes.json();
    assert.match(tok1, /^qs_/);
    console.log("PASS 4: /v1/auth/pair issues device session");

    const authHeaders = (tok) => ({
      Authorization: `Bearer ${tok}`,
      "Quiet-Protocol": "4",
      "Quiet-App": "0.2.20/linux",
    });

    // 4. Generate one-time pairing code & pair device 2 (web client)
    const codeRes = await fetch(`${base}/v1/pair`, { method: "POST", headers: authHeaders(tok1) });
    assert.equal(codeRes.status, 200);
    const { code, link } = await codeRes.json();
    assert.match(code, /^qp_/);
    assert.equal(link, `https://quiet-sync.lazycat1012.heiyu.space/pair#${code}`);

    const pair2Res = await fetch(`${base}/v1/auth/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Quiet-Protocol": "4", "Quiet-App": "0.2.20/web" },
      body: JSON.stringify({ secret: code, device_id: "dev-2", device_name: "Web Client", platform: "web" }),
    });
    assert.equal(pair2Res.status, 200);
    const { token: tok2 } = await pair2Res.json();
    assert.match(tok2, /^qs_/);

    // Reusing one-time code must fail
    const pair2Again = await fetch(`${base}/v1/auth/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Quiet-Protocol": "4" },
      body: JSON.stringify({ secret: code, device_id: "dev-3", device_name: "Dup", platform: "web" }),
    });
    assert.equal(pair2Again.status, 401);
    console.log("PASS 5: One-time pairing code works once and rejects reuse");

    // 5. Create library
    const libRes = await fetch(`${base}/v1/libraries`, {
      method: "POST",
      headers: { ...authHeaders(tok1), "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Notes", format: 6 }),
    });
    assert.equal(libRes.status, 201);
    const lib = await libRes.json();
    assert.match(lib.id, /^l_/);
    console.log("PASS 6: Created library", lib.id);

    // 6. Connect WebSocket as device 2 using browser subprotocol (`quiet, bearer.<tok2>`)
    const wsUrl = `ws://127.0.0.1:${srv.port}/v1/libraries/${lib.id}/live?protocol=4&caps=peers`;
    const wsMessages = [];
    const ws = new WebSocket(wsUrl, ["quiet", `bearer.${tok2}`]);
    ws.on("message", (data, isBinary) => {
      wsMessages.push(isBinary ? data : JSON.parse(data.toString("utf8")));
    });
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
      ws.once("unexpected-response", (_req, res) => reject(new Error(`WS unexpected HTTP ${res.statusCode}`)));
    });
    assert.equal(ws.protocol, "quiet");

    // Wait for initial head + peers message
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(wsMessages.some((m) => m.type === "head" && m.seq === 0));

    // Ping/Pong auto-response
    ws.send(JSON.stringify({ type: "ping" }));
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(wsMessages.some((m) => m.type === "pong"));
    console.log("PASS 7: WebSocket subprotocol auth + initial head + ping/pong works");

    // 7. Upload small blob + large (>64KB) FS blob + tree + commit, then move head
    const smallBytes = Buffer.from("# Hello Quiet\nSynced on LazyCat!", "utf8");
    const smallSha = objectSha("blob", smallBytes);
    const largeBytes = Buffer.alloc(100 * 1024, 0x41); // 100 KB -> stored on local FS R2
    const largeSha = objectSha("blob", largeBytes);

    const treeObj = [
      { name: "hello.md", kind: "file", sha: smallSha, size: smallBytes.length },
      { name: "large.bin", kind: "file", sha: largeSha, size: largeBytes.length },
    ];
    const treeBytes = Buffer.from(JSON.stringify(treeObj), "utf8");
    const treeSha = objectSha("tree", treeBytes);

    const commitObj = {
      v: 1,
      tree: treeSha,
      parent: null,
      device: "dev-1",
      device_name: "Test Linux",
      time: Date.now(),
      message: "Initial note",
      enc: "none",
      format: 6,
      app: "0.2.20/linux",
    };
    const commitBytes = Buffer.from(JSON.stringify(commitObj), "utf8");
    const commitSha = objectSha("commit", commitBytes);

    for (const [sha, kind, bytes] of [
      [smallSha, "blob", smallBytes],
      [largeSha, "blob", largeBytes],
      [treeSha, "tree", treeBytes],
      [commitSha, "commit", commitBytes],
    ]) {
      const r = await fetch(`${base}/v1/objects/${sha}`, {
        method: "PUT",
        headers: { ...authHeaders(tok1), "Quiet-Object": kind },
        body: bytes,
      });
      assert.equal(r.status, 200, `PUT ${kind} ${sha} failed: ${await r.clone().text()}`);
    }

    const headRes = await fetch(`${base}/v1/libraries/${lib.id}/head`, {
      method: "POST",
      headers: { ...authHeaders(tok1), "Content-Type": "application/json" },
      body: JSON.stringify({ expect: null, commit: commitSha }),
    });
    assert.equal(headRes.status, 200, await headRes.clone().text());
    const newHead = await headRes.json();
    assert.equal(newHead.commit, commitSha);
    assert.equal(newHead.seq, 1);

    // Wait for live WS push to device 2
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(wsMessages.some((m) => m.type === "head" && m.commit === commitSha && m.seq === 1));
    console.log("PASS 8: Small SQLite + >64KB FS blob upload, commit verify, head move, and live WS push all work");

    // 8. Pull /changes, GET /objects/:sha, and GET /v1/me/space
    const getLarge = await fetch(`${base}/v1/objects/${largeSha}`, { headers: authHeaders(tok2) });
    assert.equal(getLarge.status, 200);
    const gotLargeBuf = Buffer.from(await getLarge.arrayBuffer());
    assert.equal(gotLargeBuf.length, largeBytes.length);
    assert.equal(sha1hex(gotLargeBuf), sha1hex(largeBytes));

    const spaceRes = await fetch(`${base}/v1/me/space`, { headers: authHeaders(tok2) });
    assert.equal(spaceRes.status, 200);
    const sp = await spaceRes.json();
    assert.equal(sp.libraries.length, 1);
    assert.equal(sp.libraries[0].current.files, 2);
    console.log("PASS 9: Object retrieval & /v1/me/space accounting verified");

    // 9. Trigger ZIP export & verify multipart R2 write + one-time download
    const expStart = await fetch(`${base}/v1/me/export`, {
      method: "POST",
      headers: { ...authHeaders(tok1), "Content-Type": "application/json" },
      body: JSON.stringify({ history: false }),
    });
    assert.equal(expStart.status, 202);
    const exp = await expStart.json();

    let readyExp = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const r = await fetch(`${base}/v1/me/export/${exp.id}`, { headers: authHeaders(tok1) });
      const j = await r.json();
      if (j.status === "ready") {
        readyExp = j;
        break;
      }
      assert.notEqual(j.status, "failed", "Export failed");
    }
    assert.ok(readyExp && readyExp.url, "Export did not become ready");
    const dlPath = new URL(readyExp.url).pathname;
    const zipRes = await fetch(`${base}${dlPath}`);
    assert.equal(zipRes.status, 200);
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    assert.equal(zipBuf.subarray(0, 2).toString("ascii"), "PK"); // valid ZIP header
    console.log("PASS 10: Background alarm ZIP export via FS multipart upload verified, bytes =", zipBuf.length);

    ws.close();
    await srv.close();

    // 10. Restart server on same dataDir and verify full persistence!
    srv = await createQuietSyncServer({
      dataDir: tempDir,
      host: "127.0.0.1",
      port: 0,
      quietKey: TEST_KEY,
      allowedOrigins: "https://app.quiet.md",
      publicApi: "https://quiet-sync.lazycat1012.heiyu.space",
    });
    base = `http://127.0.0.1:${srv.port}`;

    const libsAfter = await fetch(`${base}/v1/libraries`, { headers: authHeaders(tok1) });
    assert.equal(libsAfter.status, 200);
    const libsJson = await libsAfter.json();
    assert.equal(libsJson.libraries.length, 1);
    assert.equal(libsJson.libraries[0].head, commitSha);

    const histAfter = await fetch(`${base}/v1/libraries/${lib.id}/history`, {
      method: "POST",
      headers: { ...authHeaders(tok1), "Content-Type": "application/json" },
      body: JSON.stringify({ path: "hello.md" }),
    });
    assert.equal(histAfter.status, 200);
    const histJson = await histAfter.json();
    assert.equal(histJson.versions.length, 1);
    assert.equal(histJson.versions[0].sha, smallSha);
    console.log("PASS 11: Full persistence across server restart verified!");

    await srv.close();

    // 12. Verify offline Web WASM static serving (`/`, `/server`, `/sw.js`, `/a/*`, `/z/*.br`, `/auth/environment`)
    const mockWebDir = join(tempDir, "mock-web");
    mkdirSync(join(mockWebDir, "a"), { recursive: true });
    mkdirSync(join(mockWebDir, "z"), { recursive: true });
    writeFileSync(join(mockWebDir, "index.html"), "<!doctype html><title>Quiet Web</title>");
    writeFileSync(join(mockWebDir, "sw.js"), "// sw");
    writeFileSync(join(mockWebDir, "a", "boot.123456.js"), "console.log('boot');");
    const fakeWasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    writeFileSync(join(mockWebDir, "z", "quiet_md.123456.wasm.br"), brotliCompressSync(fakeWasm));

    srv = await createQuietSyncServer({
      dataDir: tempDir,
      webDir: mockWebDir,
      host: "127.0.0.1",
      port: 0,
      quietKey: TEST_KEY,
      allowedOrigins: "https://app.quiet.md,https://quiet-sync.lazycat1012.heiyu.space",
      publicApi: "https://quiet-sync.lazycat1012.heiyu.space",
    });
    base = `http://127.0.0.1:${srv.port}`;

    const webRoot = await fetch(`${base}/`);
    assert.equal(webRoot.status, 200);
    assert.equal(webRoot.headers.get("x-quiet-shell"), "1");
    assert.match(webRoot.headers.get("content-security-policy") || "", /wasm-unsafe-eval/);
    assert.match(await webRoot.text(), /Quiet Web/);

    const serverInfo = await fetch(`${base}/server`, { headers: { "Accept-Language": "zh-CN" } });
    assert.equal(serverInfo.status, 200);
    assert.match(await serverInfo.text(), /https:\/\/quiet-sync\.lazycat1012\.heiyu\.space/);

    const swRes = await fetch(`${base}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers.get("cache-control"), "no-cache");

    const assetRes = await fetch(`${base}/a/boot.123456.js`);
    assert.equal(assetRes.status, 200);
    assert.match(assetRes.headers.get("cache-control") || "", /immutable/);

    const wasmRes = await fetch(`${base}/z/quiet_md.123456.wasm`);
    assert.equal(wasmRes.status, 200);
    assert.equal(wasmRes.headers.get("content-type"), "application/wasm");
    const gotWasm = Buffer.from(await wasmRes.arrayBuffer());
    assert.deepEqual(gotWasm, fakeWasm);

    const envRes = await fetch(`${base}/auth/environment`);
    assert.equal(envRes.status, 200);
    assert.deepEqual(await envRes.json(), { environment: "prod" });
    console.log("PASS 12: Offline Web WASM static routes, CSP, brotli, and /server route verified!");
  } finally {
    await srv.close().catch(() => {});
    rmSync(tempDir, { recursive: true, force: true });
  }
}

await run();
console.log("ALL 12 END-TO-END PROTOCOL & WEB TESTS PASSED!");
