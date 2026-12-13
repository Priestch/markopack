/**
 * End-to-end tests for `base` and `assetPrefix` across:
 *   1. @markopack/core/utils/base normalization & validation
 *   2. Router matching + trailingSlashes + link-assets + HtmlRspackPlugin under `base`
 *   3. Independent `assetPrefix` (external CDN URL and same-origin subpath)
 *   4. `import.meta.env.BASE_URL` + SSR-imported image publicPath alignment
 *   5. `adapter-static` SSG build + `startPreview` under `base`
 *   6. `dev()` under `base` + external `assetPrefix` (local fallback), `public/`,
 *      dot-path route, SSE reload endpoints, and hot route discovery (`watchRoutes`)
 *   7. `rspack` `output.publicPath` override sync + `"auto"` fail-fast guard
 *
 * Usage: node scripts/test-base.mjs  (expects @markopack/* already built)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import {
  normalizeBase,
  normalizeAssetPrefix,
  isExternalAssetPrefix,
  localAssetPrefixForDev,
  stripBase,
  prependBase,
} from "../packages/core/dist/utils/base.js";
import { build, dev } from "@markopack/rspack";
import staticAdapter from "@markopack/adapter-static";

const workspaceRoot = path.resolve(new URL("..", import.meta.url).pathname);
const exampleRoot = path.join(workspaceRoot, "examples/rspack-basic");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "markopack-base-test-"));

// 1x1 transparent PNG (67 bytes) for SSR-imported image publicPath check.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms = 20_000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      const result = await fn();
      if (result) return result;
    } catch {
      // not ready yet
    }
    await wait(250);
  }
  throw new Error(`condition not met within ${ms}ms`);
}

function loadServerBundle(bundlePath) {
  const req = createRequire(import.meta.url);
  for (const key of Object.keys(req.cache)) {
    if (key.startsWith(path.dirname(bundlePath))) {
      delete req.cache[key];
    }
  }
  // Clear dev global manifest so the server bundle uses its embedded production manifest.
  delete globalThis.__MARKO_MANIFEST__;
  delete globalThis.__marko_run__;
  req(bundlePath);
  return globalThis.__marko_run__;
}

function createFixtureApp(name) {
  const appRoot = path.join(tmpRoot, name);
  fs.mkdirSync(path.join(appRoot, "src/routes/about"), { recursive: true });
  fs.mkdirSync(path.join(appRoot, "src/routes/sitemap`.`xml"), { recursive: true });
  fs.mkdirSync(path.join(appRoot, "public"), { recursive: true });

  // Symlink node_modules from examples/rspack-basic so marko / @marko/run resolve.
  fs.symlinkSync(
    path.join(exampleRoot, "node_modules"),
    path.join(appRoot, "node_modules"),
    "dir",
  );

  fs.writeFileSync(
    path.join(appRoot, "package.json"),
    JSON.stringify({ name: `fixture-${name}`, private: true, type: "module" }),
  );
  fs.writeFileSync(path.join(appRoot, "src/index.ts"), "export {};\n");
  fs.writeFileSync(path.join(appRoot, "src/logo.png"), TINY_PNG);

  fs.writeFileSync(
    path.join(appRoot, "src/routes/+layout.marko"),
    `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Base Fixture</title></head>
<body><\${input.content}/></body>
</html>
`,
  );

  // Uses import.meta.env.BASE_URL + a server-imported PNG image (with large
  // inline-bypass? No, Rspack's type:"asset" inlines <8KB as data: URI unless
  // >=8KB — pad PNG to 10KB so Rspack emits a real file URL with publicPath!).
  const bigPng = Buffer.concat([TINY_PNG, Buffer.alloc(10 * 1024)]);
  fs.writeFileSync(path.join(appRoot, "src/logo.png"), bigPng);

  fs.writeFileSync(
    path.join(appRoot, "src/routes/+page.marko"),
    `import logo from "../logo.png";
<const/baseUrl=import.meta.env.BASE_URL/>
<main data-base=baseUrl>
  <h1>Fixture Home</h1>
  <img class="brand-logo" src=logo alt="logo"/>
  <a href=\`\${baseUrl}about\`>About</a>
  <a href=\`\${baseUrl}pub.html\`>Public HTML</a>
  <a href="/outside">Parent Site</a>
</main>
`,
  );

  fs.writeFileSync(
    path.join(appRoot, "src/routes/about/+page.marko"),
    `<style>.about-probe { color: rgb(1, 2, 3); }</style>
<let/count=0/>
<section class="about-probe">
  <h1>Fixture About</h1>
  <button onClick() { count++; }>\${count}</button>
</section>
`,
  );

  fs.writeFileSync(
    path.join(appRoot, "src/routes/+404.marko"),
    `<h1>Custom Subpath 404</h1>\n`,
  );

  fs.writeFileSync(
    path.join(appRoot, "src/routes/sitemap`.`xml/+handler.ts"),
    `export function GET() {
  return new Response("<urlset><url>/ok</url></urlset>", {
    headers: { "content-type": "application/xml" },
  });
}
`,
  );

  fs.writeFileSync(path.join(appRoot, "public/hello.txt"), "hello-from-public");
  fs.writeFileSync(
    path.join(appRoot, "public/pub.html"),
    "<!doctype html><p>Static Public Page</p>",
  );

  return appRoot;
}

try {
  // --- 1. Normalization & validation unit tests ----------------------------
  console.log("1. Testing base/assetPrefix utilities...");
  assert.equal(normalizeBase(undefined), "/");
  assert.equal(normalizeBase(""), "/");
  assert.equal(normalizeBase("/"), "/");
  assert.equal(normalizeBase("docs"), "/docs/");
  assert.equal(normalizeBase("/docs"), "/docs/");
  assert.equal(normalizeBase("/docs/"), "/docs/");
  assert.equal(normalizeBase("/docs/v2"), "/docs/v2/");
  assert.equal(normalizeBase("/文档/"), "/文档/");

  for (const bad of [
    "https://cdn.example.com/docs/",
    "http://cdn.example.com/",
    "//cdn.example.com/docs/",
    "./docs",
    "../docs",
    "/docs?a=1",
    "/docs#frag",
    "/a//b",
    "/a/../b",
    '/docs"x',
  ]) {
    assert.throws(() => normalizeBase(bad), `expected normalizeBase(${JSON.stringify(bad)}) to throw`);
  }

  assert.equal(normalizeAssetPrefix(undefined, "/docs"), "/docs/");
  assert.equal(normalizeAssetPrefix("", "/docs"), "/docs/");
  assert.equal(normalizeAssetPrefix("/assets", "/docs"), "/assets/");
  assert.equal(normalizeAssetPrefix("https://cdn.example.com", "/docs"), "https://cdn.example.com/");
  assert.equal(normalizeAssetPrefix("https://cdn.example.com/app", "/docs"), "https://cdn.example.com/app/");
  assert.equal(normalizeAssetPrefix("//cdn.example.com/app", "/docs"), "//cdn.example.com/app/");
  assert.equal(isExternalAssetPrefix("https://cdn.example.com/app/"), true);
  assert.equal(isExternalAssetPrefix("//cdn.example.com/app/"), true);
  assert.equal(isExternalAssetPrefix("/assets/"), false);
  assert.equal(localAssetPrefixForDev("https://cdn.example.com/app/"), "/app/");
  assert.equal(localAssetPrefixForDev("https://cdn.example.com/"), "/");
  assert.equal(localAssetPrefixForDev("//cdn.example.com/sub/v1/"), "/sub/v1/");
  assert.equal(localAssetPrefixForDev("/assets/"), "/assets/");

  for (const bad of ["auto", "./assets", "../assets", "javascript://foo", "https://cdn.example.com/?x=1"]) {
    assert.throws(
      () => normalizeAssetPrefix(bad, "/"),
      `expected normalizeAssetPrefix(${JSON.stringify(bad)}) to throw`,
    );
  }

  assert.equal(stripBase("/docs", "/docs/"), "/");
  assert.equal(stripBase("/docs/", "/docs/"), "/");
  assert.equal(stripBase("/docs/about", "/docs/"), "/about");
  assert.equal(stripBase("/docs2/about", "/docs/"), null);
  assert.equal(stripBase("/", "/docs/"), null);
  assert.equal(stripBase("/%E6%96%87%E6%A1%A3/about", "/文档/"), "/about");
  assert.equal(prependBase("/", "/docs/"), "/docs/");
  assert.equal(prependBase("/about", "/docs/"), "/docs/about");
  assert.equal(prependBase("/about", "/"), "/about");
  console.log("  ok   base/assetPrefix normalization & helpers");

  // --- 2. Build examples/rspack-basic with base: "/subpath" ----------------
  console.log("2. Testing production build with base='/subpath'...");
  {
    const outDir = path.join(tmpRoot, "basic-subpath");
    await build({
      root: exampleRoot,
      entry: "./src/index.ts",
      outputDir: outDir,
      mode: "production",
      base: "/subpath",
    });

    const serverBundle = path.join(outDir, "server/index.cjs");
    const serverSource = fs.readFileSync(serverBundle, "utf8");
    const run = loadServerBundle(serverBundle);

    assert.equal(run.match("GET", "/subpath")?.path, "/");
    assert.equal(run.match("GET", "/subpath/")?.path, "/");
    assert.equal(run.match("GET", "/subpath/about")?.path, "/about");
    assert.deepEqual(run.match("GET", "/subpath/blog/hello")?.params, { slug: "hello" });
    assert.deepEqual(run.match("GET", "/subpath/docs/a/b")?.params, { rest: "a/b" });
    assert.equal(run.match("GET", "/"), null);
    assert.equal(run.match("GET", "/about"), null);
    assert.equal(run.match("GET", "/subpath2/about"), null);

    // Base root `/subpath/` must NOT redirect under default RedirectWithout.
    const rootRes = await run.fetch(new Request("http://localhost/subpath/"));
    assert.equal(rootRes.status, 200);
    const rootHtml = await rootRes.text();
    assert.ok(rootHtml.includes("route atlas"));

    // Non-root trailing slash `/subpath/about/` redirects to `/subpath/about`.
    const slashRes = await run.fetch(new Request("http://localhost/subpath/about/"));
    assert.equal(slashRes.status, 302);
    assert.equal(slashRes.headers.get("location"), "http://localhost/subpath/about");

    // Out-of-base request returns 404.
    const outRes = await run.fetch(new Request("http://localhost/about"));
    assert.equal(outRes.status, 404);

    // SSR HTML asset links & scripts carry `/subpath/` and resolve to dist/client/.
    const aboutRes = await run.fetch(new Request("http://localhost/subpath/about"));
    assert.equal(aboutRes.status, 200);
    const aboutHtml = await aboutRes.text();
    const cssLinks = [...aboutHtml.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]);
    const scriptSrcs = [...aboutHtml.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(cssLinks.length > 0, "expected stylesheet link on /subpath/about");
    assert.ok(scriptSrcs.length > 0, "expected script tag on /subpath/about");
    for (const url of [...cssLinks, ...scriptSrcs]) {
      assert.ok(url.startsWith("/subpath/static/"), `expected /subpath/static/ prefix, got ${url}`);
      const rel = url.slice("/subpath/".length);
      assert.ok(fs.existsSync(path.join(outDir, "client", rel)), `missing emitted asset ${rel}`);
    }

    // Lazy load-entry manifest entry also carries `/subpath/`.
    assert.match(serverSource, /\/subpath\/static\/js\/lazy-panel_[^"]+\.js/);
    // Client runtime chunk sets __webpack_require__.p = "/subpath/" for async/lazy chunks.
    const jsFiles = fs.readdirSync(path.join(outDir, "client/static/js"));
    const runtimeFile = jsFiles.find((f) => /^runtime\..+\.js$/.test(f));
    assert.ok(runtimeFile, "expected shared runtime chunk");
    const runtimeCode = fs.readFileSync(path.join(outDir, "client/static/js", runtimeFile), "utf8");
    assert.ok(runtimeCode.includes('"/subpath/"'), "runtime chunk missing publicPath '/subpath/'");
    // Fallback index.html uses `/subpath/`.
    const fallbackHtml = fs.readFileSync(path.join(outDir, "client/index.html"), "utf8");
    assert.ok(!fallbackHtml.includes('src="/static/'), "fallback index.html leaked root /static/");
    console.log("  ok   router, trailingSlashes, link-assets, runtime publicPath, lazy manifest under base='/subpath'");
  }

  // --- 3. External CDN assetPrefix + base separation -----------------------
  console.log("3. Testing base='/docs' + external assetPrefix='https://cdn.example.com/assets'...");
  {
    const outDir = path.join(tmpRoot, "basic-cdn");
    await build({
      root: exampleRoot,
      entry: "./src/index.ts",
      outputDir: outDir,
      mode: "production",
      base: "/docs",
      assetPrefix: "https://cdn.example.com/assets",
    });

    const run = loadServerBundle(path.join(outDir, "server/index.cjs"));
    assert.equal(run.match("GET", "/docs/about")?.path, "/about");
    assert.equal(run.match("GET", "/about"), null);

    const aboutHtml = await (await run.fetch(new Request("http://localhost/docs/about"))).text();
    const cssLinks = [...aboutHtml.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]);
    const scriptSrcs = [...aboutHtml.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(cssLinks.length > 0 && scriptSrcs.length > 0);
    for (const url of [...cssLinks, ...scriptSrcs]) {
      assert.ok(
        url.startsWith("https://cdn.example.com/assets/static/"),
        `expected CDN prefix, got ${url}`,
      );
    }
    console.log("  ok   routes under /docs, assets under https://cdn.example.com/assets/");
  }

  // --- 4. Asset-only assetPrefix (default base="/") ------------------------
  console.log("4. Testing asset-only assetPrefix='/cdn-only' with default base='/'...");
  {
    const outDir = path.join(tmpRoot, "basic-asset-only");
    await build({
      root: exampleRoot,
      entry: "./src/index.ts",
      outputDir: outDir,
      mode: "production",
      assetPrefix: "/cdn-only",
    });

    const run = loadServerBundle(path.join(outDir, "server/index.cjs"));
    assert.equal(run.match("GET", "/about")?.path, "/about");
    assert.equal(run.match("GET", "/cdn-only/about"), null);
    const aboutHtml = await (await run.fetch(new Request("http://localhost/about"))).text();
    assert.ok(aboutHtml.includes('href="/cdn-only/static/css/'));
    assert.ok(aboutHtml.includes('src="/cdn-only/static/js/'));
    console.log("  ok   asset-only assetPrefix keeps routes at /");
  }

  // --- 5. Fixture SSG build (adapter-static + BASE_URL + SSR image + preview) ---
  console.log("5. Testing fixture SSG (adapter-static + BASE_URL + SSR image + preview)...");
  {
    const appRoot = createFixtureApp("ssg");
    const outDir = path.join(appRoot, "dist");
    const adapter = staticAdapter();
    await build({
      root: appRoot,
      entry: "./src/index.ts",
      outputDir: outDir,
      mode: "production",
      base: "/docs/",
      adapter,
    });

    const publicDir = path.join(outDir, "server/public");
    assert.ok(!fs.existsSync(path.join(publicDir, "docs")), "base dir leaked into static output");

    const indexHtml = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");
    const aboutHtml = fs.readFileSync(path.join(publicDir, "about.html"), "utf8");
    const notFoundHtml = fs.readFileSync(path.join(publicDir, "404.html"), "utf8");
    const sitemapXml = fs.readFileSync(path.join(publicDir, "sitemap.xml"), "utf8");

    assert.ok(indexHtml.includes('data-base="/docs/"'), `import.meta.env.BASE_URL missing in SSR: ${indexHtml}`);
    const imgMatch = indexHtml.match(/<img[^>]*\bsrc=(?:"([^"]+)"|([^\s>]+))/);
    const imgSrc = imgMatch?.[1] ?? imgMatch?.[2];
    assert.ok(imgSrc && imgSrc.startsWith("/docs/static/media/logo."), `SSR image missing /docs/ publicPath: ${imgSrc}`);
    assert.ok(aboutHtml.includes('href="/docs/static/css/'));
    assert.ok(aboutHtml.includes('src="/docs/static/js/'));
    assert.ok(notFoundHtml.includes("Custom Subpath 404"));
    assert.ok(sitemapXml.includes("<urlset>"));
    assert.equal(fs.readFileSync(path.join(publicDir, "hello.txt"), "utf8"), "hello-from-public");
    assert.equal(
      fs.readFileSync(path.join(publicDir, "pub.html"), "utf8"),
      "<!doctype html><p>Static Public Page</p>",
    );

    // Verify all referenced `/docs/static/...` assets (including SSR-imported image) exist in publicDir.
    assert.ok(
      fs.existsSync(path.join(publicDir, imgSrc.slice("/docs/".length))),
      `missing emitted SSR image ${imgSrc}`,
    );
    for (const m of aboutHtml.matchAll(/(?:href|src)="(\/docs\/static\/[^"]+)"/g)) {
      const rel = m[1].slice("/docs/".length);
      assert.ok(fs.existsSync(path.join(publicDir, rel)), `missing static asset ${rel}`);
    }

    // Verify startPreview under base="/docs/" (standalone adapter instance).
    const previewAdapter = staticAdapter({ base: "/docs/" });
    const preview = await previewAdapter.startPreview({
      entry: undefined,
      options: { cwd: appRoot, args: [], port: 0, dir: path.join(outDir, "server") },
    });
    try {
      const origin = `http://127.0.0.1:${preview.port}`;
      assert.equal((await fetch(`${origin}/docs`)).status, 200);
      assert.equal((await fetch(`${origin}/docs/`)).status, 200);
      assert.equal((await fetch(`${origin}/docs/about`)).status, 200);
      assert.equal((await fetch(`${origin}${imgSrc}`)).status, 200);
      assert.equal(await (await fetch(`${origin}/docs/hello.txt`)).text(), "hello-from-public");
      const cssRef = aboutHtml.match(/href="(\/docs\/static\/css\/[^"]+)"/)?.[1];
      assert.equal((await fetch(`${origin}${cssRef}`)).status, 200);
      const missRes = await fetch(`${origin}/docs/no-such-page`, { redirect: "manual" });
      assert.equal(missRes.status, 302);
      assert.equal(missRes.headers.get("location"), "/docs/404");
      const nfRes = await fetch(`${origin}/docs/404`);
      assert.equal(nfRes.status, 404);
      assert.ok((await nfRes.text()).includes("Custom Subpath 404"));
      assert.equal((await fetch(`${origin}/`)).status, 404);
    } finally {
      await preview.close();
    }
    console.log("  ok   SSG crawl, BASE_URL, SSR image publicPath, static output layout, startPreview");
  }

  // --- 6. Dev server with base + external assetPrefix + hot route watch ----
  console.log("6. Testing dev() with base='/docs' + external assetPrefix + hot route watch...");
  {
    const appRoot = createFixtureApp("dev");
    const server = await dev({
      root: appRoot,
      entry: "./src/index.ts",
      outputDir: "dist",
      port: 4410,
      base: "/docs",
      // External origin should fall back to its pathname ("/assets/") in dev.
      assetPrefix: "https://cdn.example.com/assets/",
    });

    try {
      const origin = `http://127.0.0.1:${server.port}`;

      // Wait for initial compile + server reload.
      const homeHtml = await until(async () => {
        const res = await fetch(`${origin}/docs/`);
        if (res.status !== 200) return null;
        const text = await res.text();
        return text.includes("Fixture Home") ? text : null;
      });

      assert.ok(homeHtml.includes('data-base="/docs/"'), "BASE_URL missing in dev");
      assert.ok(homeHtml.includes('<script src="/docs/__markopack_reload.js"></script>'), "reload script missing base");
      const imgMatch = homeHtml.match(/<img[^>]*\bsrc=(?:"([^"]+)"|([^\s>]+))/);
      const imgSrc = imgMatch?.[1] ?? imgMatch?.[2];
      assert.ok(imgSrc && imgSrc.startsWith("/assets/static/media/logo."), `dev SSR image prefix wrong: ${imgSrc}`);

      // Reload client served under base and points EventSource at base.
      const reloadJs = await (await fetch(`${origin}/docs/__markopack_reload.js`)).text();
      assert.ok(reloadJs.includes('"/docs/__markopack_reload"'));

      // About page links CSS/JS under `/assets/static/` and sirv serves them there.
      const aboutHtml = await (await fetch(`${origin}/docs/about`)).text();
      const cssHref = aboutHtml.match(/<link rel="stylesheet" href="([^"]+\.css)"/)?.[1];
      assert.ok(cssHref && cssHref.startsWith("/assets/static/css/"), `expected /assets/static/css/, got ${cssHref}`);
      const cssRes = await fetch(`${origin}${cssHref}?v=1`);
      assert.equal(cssRes.status, 200);
      assert.ok((await cssRes.text()).includes(".about-probe"));

      // public/ serves under `base` ("/docs/").
      const pubRes = await fetch(`${origin}/docs/hello.txt`);
      assert.equal(pubRes.status, 200);
      assert.equal(await pubRes.text(), "hello-from-public");

      // Dot-path route falls through sirv to router with `base` intact.
      const xmlRes = await fetch(`${origin}/docs/sitemap.xml`);
      assert.equal(xmlRes.status, 200);
      assert.ok((await xmlRes.text()).includes("<urlset>"));

      // Trailing slash redirect preserves `base`.
      const redirRes = await fetch(`${origin}/docs/about/`, { redirect: "manual" });
      assert.equal(redirRes.status, 302);
      assert.equal(redirRes.headers.get("location"), `${origin}/docs/about`);

      // Out-of-base requests return 404 (including unprefixed static path).
      assert.equal((await fetch(`${origin}/`)).status, 404);
      assert.equal((await fetch(`${origin}/about`)).status, 404);
      assert.equal((await fetch(`${origin}/static/css/about.css`)).status, 404);

      // Hot route discovery (`watchRoutes`) must preserve `base` on re-walk.
      fs.mkdirSync(path.join(appRoot, "src/routes/live"), { recursive: true });
      fs.writeFileSync(
        path.join(appRoot, "src/routes/live/+page.marko"),
        `<h1>Hot Route Under Base</h1>\n`,
      );
      const liveHtml = await until(async () => {
        const res = await fetch(`${origin}/docs/live`);
        if (res.status !== 200) return null;
        const text = await res.text();
        return text.includes("Hot Route Under Base") ? text : null;
      });
      assert.ok(liveHtml.includes("Hot Route Under Base"));
      // Still 404 without base after re-walk.
      assert.equal((await fetch(`${origin}/live`)).status, 404);
      console.log("  ok   dev server base, local assetPrefix fallback, public/, dot-path, hot route watch");
    } finally {
      await server.close();
    }
  }

  // --- 7. rspack config publicPath override + "auto" fail-fast guard -------
  console.log("7. Testing rspack output.publicPath override & 'auto' guard...");
  {
    const appRoot = createFixtureApp("override");
    const outDir = path.join(appRoot, "dist");
    await build({
      root: appRoot,
      entry: "./src/index.ts",
      outputDir: outDir,
      mode: "production",
      rspack(config, side) {
        if (side === "browser") {
          config.output = { ...config.output, publicPath: "/custom-pub" };
        }
      },
    });
    const run = loadServerBundle(path.join(outDir, "server/index.cjs"));
    const homeHtml = await (await run.fetch(new Request("http://localhost/"))).text();
    const aboutHtml = await (await run.fetch(new Request("http://localhost/about"))).text();
    assert.match(homeHtml, /\bsrc="?\/custom-pub\/static\/media\/logo\./, "server publicPath did not follow browser override");
    assert.ok(aboutHtml.includes('href="/custom-pub/static/css/'), "link-assets did not follow browser override");

    await assert.rejects(
      () =>
        build({
          root: appRoot,
          entry: "./src/index.ts",
          outputDir: path.join(appRoot, "dist-auto"),
          mode: "production",
          rspack(config, side) {
            if (side === "browser") {
              config.output = { ...config.output, publicPath: "auto" };
            }
          },
        }),
      /cannot be "auto"/,
    );
    console.log("  ok   output.publicPath override syncs link-assets + server; 'auto' fails fast");
  }

  // --- 8. trailingSlashes: "RedirectWith" + base SSG -----------------------
  console.log("8. Testing trailingSlashes='RedirectWith' + base='/docs/' SSG...");
  {
    const appRoot = createFixtureApp("redirect-with");
    const outDir = path.join(appRoot, "dist");
    await build({
      root: appRoot,
      entry: "./src/index.ts",
      outputDir: outDir,
      mode: "production",
      base: "/docs/",
      trailingSlashes: "RedirectWith",
      adapter: staticAdapter(),
    });

    const publicDir = path.join(outDir, "server/public");
    assert.ok(fs.readFileSync(path.join(publicDir, "index.html"), "utf8").includes("Fixture Home"));
    assert.ok(fs.readFileSync(path.join(publicDir, "about/index.html"), "utf8").includes("Fixture About"));
    assert.match(fs.readFileSync(path.join(publicDir, "about.html"), "utf8"), /url=\/docs\/about\//);
    assert.ok(fs.readFileSync(path.join(publicDir, "404/index.html"), "utf8").includes("Custom Subpath 404"));
    console.log("  ok   RedirectWith + base emits index.html, about/index.html, redirect stub, 404/index.html");
  }

  console.log("\nAll base/assetPrefix tests passed.");
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
process.exit(0);
