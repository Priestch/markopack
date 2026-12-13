# Upstream Sync Guide

This workspace vendors selected source files from `@marko/run` and official adapter packages to keep rspack integration stable.

## Source of Truth

- Always sync from the git repo (never from a local clone by default).
- Default repo: `https://github.com/marko-js/run.git`
- Default ref: `main`
- Local mirror cache path: `${TMPDIR}/markopack-sync/marko-run`

## Commands

- Check if sync would change files:

```bash
npm run sync:marko-run:check
```

- Apply sync:

```bash
npm run sync:marko-run
```

- Apply sync from custom repo/ref:

```bash
node scripts/sync-from-marko-run.mjs --repo https://github.com/marko-js/run.git --ref <commit-or-tag-or-branch>
```

- Environment overrides:

```bash
MARKO_RUN_REPO=https://github.com/marko-js/run.git MARKO_RUN_REF=<sha> npm run sync:marko-run
```

## What Gets Synced

- Core route/codegen/utils used by rspack integration:
  - `packages/run/src/vite/**` selected files
- Official adapter sources (node/static/netlify), preferring monorepo adapter paths and falling back to `node_modules/@marko/run-adapter-*`.

## What Is No Longer Synced

- `adapter/middleware.ts` — replaced by a re-export of `@marko/run/adapter/middleware` (a public export since 0.11 with an identical API).
- `utils/server.ts` — trimmed to the subset markopack's adapters use (`loadEnv`, `spawnServer`, `getAvailablePort`); the cluster-mode machinery was dropped.
- `adapter-node/src/ensure-runtime.ts` — trimmed to the production passthrough; the upstream Vite dev-server bootstrap can't run under markopack, which drives dev itself.
- Vite-shaped hooks — the vendored `Adapter` interface no longer has `plugins`/`viteConfig`, and no package depends on `vite` or `@marko/vite`. After syncing `core/src/types.ts` these local modifications must be re-applied.
- `core/src/codegen/index.ts`, `core/src/types.ts`, `adapter-static/src/index.ts`, and `adapter-static/src/crawler.ts` — carry local subpath `base` support (using `@markopack/core/utils/base`, which is not synced from upstream): `renderRouter` strips `options.base` at router entry and preserves the base root under trailing-slash policies; `adapter-static` prefixes seed/404 requests with `base`, strips `base` when writing/checking output files, ignores out-of-base links, clears stale `globalThis.__MARKO_MANIFEST__` before in-process crawl imports, and mounts `startPreview` under `base`. After syncing these files, re-apply and guard with `pnpm run test:base` and `pnpm run test:crawler`.
- `adapter-static/src/crawler.ts` — carries local fixes upstream doesn't have (as of @marko/run-adapter-static 2.0.13): (1) a bounded worker pool (100 concurrent visits) replaces the `Promise.all` promise-wave loop, the start queue is deduplicated before seeding, and the first visit error propagates after in-flight visits settle. Without the cap, peak memory scales quadratically on nav-heavy sites and static builds OOM past ~2500 routes. (2) `scheduleVisit` skips paths with a known static-asset extension (`assetExtRe`) and the `404` branch never writes a `404.html` document for one — a discovered `<a>` pointing at a file (e.g. an image pipeline's link-to-original wrapping `/_markopress/image/…/pic.png`) is not a page: visiting it only logs 404 noise and writes a junk `pic.png.html` next to where the real file belongs. Deliberately an extension allowlist, not a generic `/\.\w+$/`, so dotted page routes (`/docs/v1.2`) keep crawling. After syncing this file these fixes must be re-applied — `pnpm run test:crawler` guards them. (3) Discovered links to exact existing `.html`/`.htm` files in the output (copied from public before crawling) skip router requests; URL pathname decoding ignores query/hash, and explicit seed routes still take precedence. HTML-suffixed routes without an existing file continue crawling. (4) Only the configured 404 route may write an HTML 404 response; other 404s remain diagnostics with no output file. This prevents `privacy_policy.html.html` and ordinary missing-page documents from being emitted when a custom 404 page exists. (5) Pages are filed under the decoded request path (`toOutputPath`, used by `visit()`): a static host decodes the URL before its lookup, so `/中文` has to land at `中文.html` — upstream writes `%E4%B8%AD%E6%96%87.html`, which 404s at the route's own URL while the build stays green (verified against upstream `main` @ `8960d94`). Each segment is decoded only when the decoded text is a safe file name; decoding the whole path would turn an encoded separator such as `/blog/..%2F..%2Fescape` — an ordinary page for a dynamic or catch-all route — into a write outside the output directory. The file also awaits `finished(pageWriter)` in `visit()` to match upstream 2.0.10 (the vendored copy had drifted from an older ref, letting `crawl()` resolve while page files were still flushing). Upstream report is pending a decision.

## After Sync

Run:

```bash
npm run verify:example
npm run test:contract
npm run test:crawler
```

`test:contract` is the one that catches codegen/runtime drift (e.g. a new field the runtime reads off match objects) — run it first after any sync.

Then review and commit with a message like:

```text
chore(sync): update vendored core and adapters from @marko/run
```
