---
"@markopack/rspack": patch
---

Fix `dev({ proxy })` under `base`: proxy keys are matched and forwarded against the base-stripped (app-relative) pathname, so an `"/api"` key now serves requests like `/docs/api/...` when `base: "/docs/"` — and the proxied backend receives the same path it would receive without a base (`/api/...`), not the base-prefixed one. Covers http dispatch, hpm's own `pathFilter`/upgrade re-checks, and WebSocket upgrade matching. Out-of-base requests skip the proxy entirely and fall through to the router's base-aware 404; out-of-base upgrades are destroyed. `bypass` callbacks now see the app-relative `req.url` (consistent with the keys) and their returned paths are re-prefixed with the base before being served locally.
