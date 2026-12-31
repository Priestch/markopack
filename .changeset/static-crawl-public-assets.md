---
"@markopack/adapter-static": patch
---

Fix cold builds dropping assets written into `public/` while pages render during the crawl. SSR-time asset generation (image pipelines and the like) writes into the project's `public/` directory as pages render, but the adapter's `public/ → dist/server/public` copy runs before the crawl — so those files landed only in the source directory and the shipped output referenced files it did not contain. Only the next build — with the files already on disk from the first crawl — produced a complete deploy, and nothing failed along the way: the crawl writes only HTML, so the build stayed green while the deployed site 404ed its generated assets. The adapter now runs a second, no-clobber copy of `public/` after the crawl: files already present in the output (crawled pages, client assets) are skipped, so the existing precedence — crawled HTML over client assets over source `public/` — is unchanged; only crawl-time additions are picked up.
