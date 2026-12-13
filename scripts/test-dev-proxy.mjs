/**
 * Dev-server proxy / headers regression test.
 *
 * Starts the rspack-basic example with dev({ proxy, headers }) against a
 * local echo backend, then asserts:
 *   1. a matching request is proxied (query string preserved, backend
 *      headers forwarded, NO reload script injected into the body)
 *   2. router-served HTML still carries the SSE reload client + headers
 *   3. prefix matching is segment-boundary aware (/api/v10 is not proxied)
 *   4. static assets still serve
 *   5. with dev({ base }): proxy keys stay app-relative — the backend sees
 *      the stripped path, out-of-base requests skip the proxy (router's
 *      base 404), and ws upgrades are matched/forwarded stripped
 *   6. managed-invariant guards fail fast on entry replacement / plugin drop
 *
 * Usage: node scripts/test-dev-proxy.mjs   (expects @markopack/* already built)
 */

import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = path.resolve(new URL("..", import.meta.url).pathname);
const cwd = path.join(root, "examples/rspack-basic");
const PORT = Number(process.env.PORT) || 4321;
const TARGET_PORT = PORT + 1;
const DEV_PORT = PORT + 2;
const DEV_PORT2 = PORT + 3;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let devScript;
let proc;
let backend;

function writeDevScript(opts = {}) {
  const { base, port = DEV_PORT, wsProxy = false } = opts;
  devScript = path.join(cwd, `.dev-proxy-test${base ? "-base" : ""}.mjs`);
  const entries = [
    `    "/api/v1": { target: "http://127.0.0.1:${TARGET_PORT}", changeOrigin: true },`,
  ];
  if (wsProxy) {
    entries.push(
      `    "/ws": { target: "http://127.0.0.1:${TARGET_PORT}", ws: true, changeOrigin: true },`,
    );
  }
  fs.writeFileSync(
    devScript,
    `import { dev } from "@markopack/rspack";\n` +
      `dev({\n` +
      `  root: import.meta.dirname,\n` +
      `  entry: "./src/index.ts",\n` +
      `  outputDir: "dist",\n` +
      `  port: ${port},\n` +
      (base ? `  base: ${JSON.stringify(base)},\n` : "") +
      `  proxy: {\n` +
      entries.join("\n") +
      `\n  },\n` +
      `  headers: { "x-dev-header": "works" },\n` +
      `}).catch((e) => { console.error(e); process.exit(1); });\n`,
  );
  return devScript;
}

async function until(fn, ms = 20_000, getLogs = () => "") {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      const r = await fn();
      if (r) return r;
    } catch {
      /* not ready / not yet applied */
    }
    await wait(300);
  }
  throw new Error(`condition not met within ${ms}ms\n${getLogs().slice(-1500)}`);
}

async function startBackend() {
  // Fake product backend: echoes the request path/headers, and answers ws
  // upgrades with a minimal 101 that carries the forwarded path in a
  // response header (so tests can assert the base was stripped).
  backend = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.setHeader("x-from-backend", "yes");
    res.end(JSON.stringify({ path: req.url, host: req.headers.host }));
  });
  backend.on("upgrade", (req, socket) => {
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n" +
        `x-ws-path: ${req.url}\r\n\r\n`,
    );
    socket.end();
  });
  await new Promise((r) => backend.listen(TARGET_PORT, r));
}

function startDev(port) {
  // Clean stale dist so assets are rebuilt from scratch.
  const dist = path.join(cwd, "dist");
  fs.rmSync(dist, { recursive: true, force: true });
  try {
    execFileSync("bash", ["-c", `lsof -ti :${port} | xargs kill -9`], { stdio: "ignore" });
  } catch {}

  proc = spawn("node", [devScript], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  proc.stdout.on("data", (c) => (logs += c));
  proc.stderr.on("data", (c) => (logs += c));
  proc.on("exit", (code) => {
    if (code !== 0 && code !== null) {
      console.error(`Dev server exited with code ${code}\n${logs.slice(-2000)}`);
    }
  });
  return {
    logs: () => logs,
    waitReady: (probeUrl) =>
      until(async () => ((await fetch(probeUrl)).status === 200 ? true : null), 20_000, () => logs),
  };
}

/** Raw WebSocket upgrade probe: resolves with whatever bytes came back. */
function wsProbe(url) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const sock = net.connect(Number(u.port), u.hostname, () => {
      sock.write(
        `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\n` +
          "Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
    });
    let data = "";
    sock.on("data", (c) => (data += c.toString()));
    sock.on("close", () => resolve(data));
    sock.on("error", () => resolve(data));
    setTimeout(() => sock.destroy(), 4000).unref?.();
  });
}

async function stop() {
  if (proc && proc.exitCode == null) {
    try { process.kill(proc.pid, "SIGTERM"); } catch {}
    await wait(500);
    try { process.kill(proc.pid, "SIGKILL"); } catch {}
  }
  for (const f of [".dev-proxy-test.mjs", ".dev-proxy-test-base.mjs"]) {
    fs.rmSync(path.join(cwd, f), { force: true });
  }
  if (backend) await new Promise((r) => backend.close(r));
}

async function testProxyAndHeaders() {
  await startBackend();
  writeDevScript();
  const dev = startDev(DEV_PORT);
  await dev.waitReady(`http://127.0.0.1:${DEV_PORT}/`);
  console.log("  ok   dev server ready");

  const base = `http://127.0.0.1:${DEV_PORT}`;

  // 1. Proxy hit — forwarded, no reload-script injection, headers present.
  const hit = await fetch(`${base}/api/v1/blog?x=1`);
  const body = await hit.text();
  if (hit.status !== 200 || !JSON.parse(body).path.includes("/api/v1/blog")) {
    throw new Error(`proxy did not forward: ${hit.status} ${body}`);
  }
  if (hit.headers.get("x-from-backend") !== "yes") throw new Error("backend header missing");
  if (body.includes("__markopack_reload")) {
    throw new Error("reload script injected into proxied response");
  }
  if (hit.headers.get("x-dev-header") !== "works") throw new Error("dev headers missing on proxied response");
  console.log("  ok   proxied response: forwarded, no reload injection");

  // 2. Router HTML keeps the SSE reload client + headers.
  const page = await fetch(`${base}/about`);
  const html = await page.text();
  if (page.status !== 200 || !html.includes("__markopack_reload.js")) {
    throw new Error("router HTML lost the reload client");
  }
  if (page.headers.get("x-dev-header") !== "works") throw new Error("dev headers missing on router response");
  console.log("  ok   router HTML: reload client + headers intact");

  // 3. Segment-boundary prefix: /api/v10 must NOT hit the /api/v1 proxy.
  const miss = await fetch(`${base}/api/v10/other`);
  if (miss.status !== 404) throw new Error(`prefix boundary match failed: ${miss.status}`);
  console.log("  ok   prefix boundary: /api/v10 not proxied");

  // 4. Static assets still serve through the sirv chain.
  const asset = await fetch(`${base}/static/js/index.js`);
  if (asset.status !== 200) throw new Error(`static asset broken: ${asset.status}`);
  if (asset.headers.get("x-dev-header") !== "works") throw new Error("dev headers missing on static response");
  console.log("  ok   static asset served");

  await stop();
}

async function testProxyUnderBase() {
  writeDevScript({ base: "/docs/", port: DEV_PORT2, wsProxy: true });
  await startBackend();
  const dev = startDev(DEV_PORT2);
  const origin = `http://127.0.0.1:${DEV_PORT2}`;
  await dev.waitReady(`${origin}/docs/`);
  console.log("  ok   dev server (base /docs/) ready");

  // 1. Proxy keys are app-relative: the base-prefixed request is proxied,
  //    and the BACKEND sees the stripped path + query (no /docs prefix).
  const hit = await fetch(`${origin}/docs/api/v1/blog?x=1`);
  const body = await hit.text();
  const echoed = JSON.parse(body);
  if (hit.status !== 200 || echoed.path !== "/api/v1/blog?x=1") {
    throw new Error(`proxy under base forwarded wrong path: ${hit.status} ${body}`);
  }
  if (hit.headers.get("x-from-backend") !== "yes") throw new Error("backend header missing under base");
  console.log("  ok   proxied under base: backend sees stripped path");

  // 2. Out-of-base request: NOT proxied (the backend would answer 200) —
  //    it falls through to the router's base-aware 404.
  const miss = await fetch(`${origin}/api/v1/blog`);
  const missBody = await miss.text();
  if (miss.status !== 404 || !missBody.includes('base "/docs/"')) {
    throw new Error(`out-of-base request not handled by router 404: ${miss.status} ${missBody.slice(0, 200)}`);
  }
  console.log("  ok   out-of-base request skips proxy, router 404 with base hint");

  // 3. Segment boundary survives the strip: /docs/api/v10 is not proxied.
  const boundary = await fetch(`${origin}/docs/api/v10/other`);
  if (boundary.status !== 404) throw new Error(`prefix boundary under base failed: ${boundary.status}`);
  console.log("  ok   prefix boundary under base: /docs/api/v10 not proxied");

  // 4. Router HTML under base keeps the base-prefixed reload client.
  const page = await fetch(`${origin}/docs/about`);
  const html = await page.text();
  if (page.status !== 200 || !html.includes("/docs/__markopack_reload.js")) {
    throw new Error("router HTML under base lost the reload client");
  }
  console.log("  ok   router HTML under base: reload client base-prefixed");

  // 5. ws upgrade: matched and forwarded stripped (target echoes the path
  //    it received in x-ws-path); out-of-base upgrades are destroyed.
  const ws = await wsProbe(`${origin}/docs/ws/chat`);
  if (!/^HTTP\/1\.1 101/.test(ws)) {
    throw new Error(`ws upgrade under base not proxied: ${JSON.stringify(ws.slice(0, 200))}`);
  }
  if (!/x-ws-path: \/ws\/chat/.test(ws)) {
    throw new Error(`ws upgrade forwarded with base prefix: ${JSON.stringify(ws.slice(0, 200))}`);
  }
  console.log("  ok   ws upgrade under base: matched + forwarded stripped");
  const wsMiss = await wsProbe(`${origin}/ws/chat`);
  if (/^HTTP\/1\.1 101/.test(wsMiss)) {
    throw new Error("out-of-base ws upgrade was proxied");
  }
  console.log("  ok   out-of-base ws upgrade destroyed");

  await stop();
}

async function testInvariantGuards() {
  const { build } = await import(
    path.join(root, "packages/rspack/dist/index.js")
  );

  try {
    await build({
      root: cwd,
      rspack: (c) => ({ ...c, entry: { other: "./src/index.ts" } }),
    });
    throw new Error("entry replacement was not caught");
  } catch (e) {
    if (!/managed `entry`/.test(e.message)) throw e;
  }
  console.log("  ok   guard: managed entry replacement fails fast");

  try {
    await build({
      root: cwd,
      rspack: (c) => ({ ...c, plugins: [] }),
    });
    throw new Error("plugin drop was not caught");
  } catch (e) {
    if (!/dropped the MarkoRspackPlugin/.test(e.message)) throw e;
  }
  console.log("  ok   guard: MarkoRspackPlugin removal fails fast");
}

async function main() {
  try {
    await testProxyAndHeaders();
    await testProxyUnderBase();
    await testInvariantGuards();
    console.log("\nAll dev-proxy checks passed.");
  } catch (err) {
    console.error(`\nFAIL: ${err.message}`);
    await stop();
    process.exit(1);
  }
  // Lingering keep-alive sockets from fetch keep the loop alive — exit.
  process.exit(0);
}

main().catch(async (err) => {
  console.error(err);
  await stop();
  process.exit(1);
});
