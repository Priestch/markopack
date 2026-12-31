/**
 * Test each adapter with the rspack build.
 * Usage: node scripts/test-adapters.mjs
 */

import { build } from "@markopack/rspack";
import path from "node:path";
import fs from "node:fs";

const root = path.resolve("examples/rspack-basic");
const results = [];

async function testAdapter(name, adapterFn) {
  const outputDir = path.join(root, "dist", `test-${name}`);
  const label = `adapter-${name}`;

  try {
    const adapter = adapterFn();

    // Test configure hook
    adapter?.configure?.({ root, isBuild: true });

    // Test runtimeInclude hook
    const runtimeInclude = await adapter?.runtimeInclude?.();
    console.log(`  ${label}: runtimeInclude=${runtimeInclude ?? "none"}`);
    // Test typeInfo hook
    if (adapter?.typeInfo) {
      const type = await adapter.typeInfo((s) => {});
      console.log(`  ${label}: typeInfo=${type}`);
    }

    // Test buildEnd hook existence
    console.log(`  ${label}: buildEnd=${!!adapter?.buildEnd}`);

    // Now do a real build
    const start = performance.now();
    await build({
      root,
      entry: "./src/index.ts",
      outputDir,
      mode: "production",
      adapter,
    });

    // Verify output exists
    const serverExists = fs.existsSync(path.join(outputDir, "server/index.cjs"));
    const clientExists = fs.existsSync(path.join(outputDir, "client/index.html"));
    const elapsed = ((performance.now() - start) / 1000).toFixed(2);

    // For static adapter, server bundle gets deleted after crawling — check for public/ instead
    if (name === "static") {
      const publicDir = path.join(outputDir, "server/public");
      if (!fs.existsSync(publicDir)) {
        throw new Error("static adapter did not generate public/ directory");
      }
      const files = [];
      function walk(dir) {
        for (const f of fs.readdirSync(dir)) {
          const full = path.join(dir, f);
          if (fs.statSync(full).isDirectory()) walk(full);
          else files.push(path.relative(publicDir, full));
        }
      }
      walk(publicDir);
      console.log(`  ${label}: static files generated: ${files.length} (${files.slice(0, 5).join(", ")}${files.length > 5 ? "..." : ""})`);

      // Every asset referenced by a crawled page must exist in public/
      // (guards against the client bundle being emitted outside public/).
      const referenced = new Set();
      for (const file of files.filter((f) => f.endsWith(".html"))) {
        const html = fs.readFileSync(path.join(publicDir, file), "utf8");
        for (const m of html.matchAll(/(?:src|href)="(\/static\/[^"]+)"/g)) {
          referenced.add(m[1]);
        }
      }
      const missing = [...referenced].filter(
        (ref) => !fs.existsSync(path.join(publicDir, ref.slice(1))),
      );
      if (missing.length) {
        throw new Error(`static pages reference missing assets: ${missing.join(", ")}`);
      }
      console.log(`  ${label}: all ${referenced.size} referenced static assets present`);
    } else if (!serverExists || !clientExists) {
      throw new Error(`Missing output: server=${serverExists}, client=${clientExists}`);
    }

    console.log(`  ${label}: PASS (${elapsed}s)\n`);
    results.push({ name, pass: true });
  } catch (err) {
    console.log(`  ${label}: FAIL - ${err.message}\n`);
    results.push({ name, pass: false, error: err.message });
  }
}

console.log("Testing adapters with rspack build\n");

// Test 1: No adapter
await testAdapter("none", () => null);

// Test 2: adapter-node
try {
  const { default: nodeAdapter } = await import("@markopack/adapter-node");
  await testAdapter("node", nodeAdapter);
} catch (err) {
  console.log(`  adapter-node: SKIP - ${err.message}\n`);
  results.push({ name: "node", pass: false, error: err.message });
}

// Test 3: adapter-static
try {
  const { default: staticAdapter } = await import("@markopack/adapter-static");
  await testAdapter("static", () => staticAdapter());
} catch (err) {
  console.log(`  adapter-static: SKIP - ${err.message}\n`);
  results.push({ name: "static", pass: false, error: err.message });
}

// Test 3b: adapter-static — assets written into public/ while pages render
// during the crawl must reach the output. Regression guard: SSR-time asset
// generation (image pipelines and the like) happens after the adapter's
// pre-crawl public/ copy, so cold builds shipped pages referencing files
// that existed only in the source public/ — the next build alone was
// complete. Also pins the precedence: a public/ file colliding with a
// crawled page keeps losing to the rendered page.
async function testStaticCrawlAssets() {
  const workRoot = path.resolve("test/.work/adapter-static-crawl");
  fs.rmSync(workRoot, { recursive: true, force: true });
  try {
    fs.mkdirSync(path.join(workRoot, "src", "routes"), { recursive: true });
    fs.mkdirSync(path.join(workRoot, "public"), { recursive: true });
    fs.writeFileSync(path.join(workRoot, "src", "index.ts"), "");
    // The directory to write into comes from the env: bundling the page into
    // dist/server/index.cjs erases any import.meta.url-relative reasoning.
    fs.writeFileSync(
      path.join(workRoot, "src", "routes", "crawl-asset.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import path from "node:path";',
        "",
        "// Emulates an SSR pipeline emitting an asset while the page renders.",
        "export function writeCrawlAsset() {",
        "  const dir = process.env.CRAWL_ASSET_DIR;",
        "  if (dir) {",
        '    mkdirSync(path.join(dir, "generated"), { recursive: true });',
        '    writeFileSync(path.join(dir, "generated", "crawl-asset.txt"), "written during crawl");',
        "  }",
        '  return "";',
        "}",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(workRoot, "src", "routes", "+page.marko"),
      [
        'server import { writeCrawlAsset } from "./crawl-asset.mjs"',
        "<!doctype html>",
        '<html lang="en">',
        "  <head>",
        '    <meta charset="UTF-8">',
        "    <title>crawl asset</title>",
        "  </head>",
        "  <body>",
        '    <div#app>${writeCrawlAsset()}crawl asset page</div>',
        "  </body>",
        "</html>",
        "",
      ].join("\n"),
    );
    // Same URL as the crawled page — the crawl must keep winning — plus an
    // ordinary static file that only the pre-crawl copy delivers.
    fs.writeFileSync(
      path.join(workRoot, "public", "index.html"),
      "<!doctype html><p>stale public stub</p>",
    );
    fs.writeFileSync(
      path.join(workRoot, "public", "public-file.txt"),
      "shipped from source public",
    );

    const { default: staticAdapter } = await import("@markopack/adapter-static");
    const start = performance.now();
    process.env.CRAWL_ASSET_DIR = path.join(workRoot, "public");
    try {
      await build({
        root: workRoot,
        entry: "./src/index.ts",
        outputDir: "dist",
        mode: "production",
        adapter: staticAdapter(),
      });
    } finally {
      delete process.env.CRAWL_ASSET_DIR;
    }

    const outPublic = path.join(workRoot, "dist", "server", "public");
    const crawlAsset = path.join(outPublic, "generated", "crawl-asset.txt");
    if (
      !fs.existsSync(crawlAsset) ||
      fs.readFileSync(crawlAsset, "utf8") !== "written during crawl"
    ) {
      throw new Error(
        "asset written into public/ during the crawl is missing from the output",
      );
    }
    if (
      !fs.existsSync(path.join(outPublic, "public-file.txt")) ||
      fs.readFileSync(path.join(outPublic, "public-file.txt"), "utf8") !==
        "shipped from source public"
    ) {
      throw new Error("pre-crawl public/ copy no longer delivers static files");
    }
    const indexHtml = fs.readFileSync(
      path.join(outPublic, "index.html"),
      "utf8",
    );
    if (!indexHtml.includes("crawl asset page")) {
      throw new Error("crawled page missing or clobbered in the output");
    }
    if (indexHtml.includes("stale public stub")) {
      throw new Error("public/ stub overwrote the crawled page");
    }

    const elapsed = ((performance.now() - start) / 1000).toFixed(2);
    console.log(`  adapter-static-crawl-assets: PASS (${elapsed}s)\n`);
    results.push({ name: "static-crawl-assets", pass: true });
  } catch (err) {
    console.log(`  adapter-static-crawl-assets: FAIL - ${err.message}\n`);
    results.push({ name: "static-crawl-assets", pass: false, error: err.message });
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
}

await testStaticCrawlAssets();

// Test 4: adapter-netlify
try {
  const { default: netlifyAdapter } = await import("@markopack/adapter-netlify");
  await testAdapter("netlify-functions", () => netlifyAdapter());
  await testAdapter("netlify-edge", () => netlifyAdapter({ edge: true }));
} catch (err) {
  console.log(`  adapter-netlify: SKIP - ${err.message}\n`);
  results.push({ name: "netlify", pass: false, error: err.message });
}

// Summary
console.log("=".repeat(40));
for (const r of results) {
  const icon = r.pass ? "ok" : "FAIL";
  console.log(`  [${icon}] adapter-${r.name}${r.error ? `: ${r.error.slice(0, 80)}` : ""}`);
}
const passed = results.filter((r) => r.pass).length;
console.log(`\n  ${passed}/${results.length} adapters passed`);

if (passed < results.length) process.exit(1);
