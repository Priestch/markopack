---
"@markopack/core": minor
"@markopack/rspack": minor
"@markopack/adapter-static": minor
---

Add build-time `base` and `assetPrefix` support for subpath and CDN deployments:

- **`@markopack/core`**: add `@markopack/core/utils/base` normalization/stripping helpers and `options.base` support in `renderRouter` (strips `base` at router entry while preserving route types, special `+404`/`+500` routes, and trailing-slash policies).
- **`@markopack/rspack`**: add `base` and `assetPrefix` options to `build()` and `dev()`. Sync `output.publicPath` across browser and server configs, inject `import.meta.env.BASE_URL`, prefix SSR `link-assets` tags with the resolved `publicPath`, guard against `output.publicPath: "auto"`, serve `dist/client`, `public/`, and SSE reload endpoints under `base`/`assetPrefix` in `dev()` (with local pathname fallback for external CDN origins), and preserve `base` across hot route re-walks.
- **`@markopack/adapter-static`**: add `base` support to static crawling and `startPreview` — prefix seed/404 requests, strip `base` on output write so `dist/server/public/` maps directly to the deployed mount root, skip out-of-base links, deduplicate bare base root links, and clear stale `globalThis.__MARKO_MANIFEST__` before in-process crawl imports.
