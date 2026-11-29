---
"@markopack/adapter-static": patch
"create-markopack": patch
---

The static build filed each crawled page under its percent-encoded request path, so a route such as `/中文` came out as `%E4%B8%AD%E6%96%87.html` and answered 404 at its own URL on every static server (which decode the path before the lookup), while the build stayed green. `@markopack/adapter-static` now files pages under the decoded path — `中文.html` — for seed routes, `urls` entries, discovered links, redirect stubs and non-HTML routes alike; a segment with a space (`/a b`) is covered the same way. A segment is only decoded when the decoded text is a safe file name, so an encoded separator in a link (e.g. `/blog/..%2F..%2Fescape`) cannot write outside the output directory.

The `preview.mjs` that `create-markopack` generates for static projects looked files up under the raw request path, so it would have missed every page the adapter now files under its decoded path. It now resolves pages the way a static host does: under the decoded path, ignoring the query string, and without following an encoded separator out of the output directory. That also lets it serve client assets whose file names are not ASCII, which it could not before.
