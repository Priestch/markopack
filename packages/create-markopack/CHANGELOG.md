# create-markopack

## 0.7.2

## 0.7.1

## 0.7.0

## 0.6.2

## 0.6.1

### Patch Changes

- f963267: Pin the Marko compile toolchain to a single matched era

  `@markopack/compiler` now depends on exact versions of both packages it drives — `@marko/compiler 5.43.6` and `@marko/runtime-tags 6.4.16` — instead of caret ranges. The two are released in lockstep with private, semver-invisible contracts between them:

  - the translator (shipped inside `@marko/runtime-tags`) reads the compiler's internal file shape: `file.opts.filename` up to translator 6.5.2 / compiler 5.43.6, top-level `file.filename` from translator 6.5.3 / compiler 5.44.0. A mixed pair dies in `trackImportedTemplate` with `Cannot read properties of undefined (reading 'filename')`.
  - the translator's emitted imports share a contract with the bundled runtime: `_text_mark` does not exist in `@marko/runtime-tags` 6.4.8 but is emitted by the 6.4.16 translator, so an app bundling an older runtime fails at link time (`export '_text_mark' was not found`).

  With the old ranges a fresh install resolved the compiler to 5.44.0 while the translator stayed at 6.4.16 (version reuse from an exact pin elsewhere in the graph), hitting the first contract for every new install. Exact pins on both sides make any install resolve one matched pair; the `marko` peer (`5 - 6`) is untouched. When bumping to a newer era, move both pins together — e.g. translator 6.5.3 with compiler 5.44.0 — never one at a time.

  `create-markopack` scaffolds `"@marko/runtime-tags": "6.4.16"` instead of `^6.0.0`, so a fresh app bundles the same runtime era its templates are compiled with. Apps created before this change should align their own `@marko/runtime-tags` pin to their installed `@markopack/compiler`'s when upgrading.

## 0.6.0

## 0.5.1

### Patch Changes

- 70bca11: The static build filed each crawled page under its percent-encoded request path, so a route such as `/中文` came out as `%E4%B8%AD%E6%96%87.html` and answered 404 at its own URL on every static server (which decode the path before the lookup), while the build stayed green. `@markopack/adapter-static` now files pages under the decoded path — `中文.html` — for seed routes, `urls` entries, discovered links, redirect stubs and non-HTML routes alike; a segment with a space (`/a b`) is covered the same way. A segment is only decoded when the decoded text is a safe file name, so an encoded separator in a link (e.g. `/blog/..%2F..%2Fescape`) cannot write outside the output directory.

  The `preview.mjs` that `create-markopack` generates for static projects looked files up under the raw request path, so it would have missed every page the adapter now files under its decoded path. It now resolves pages the way a static host does: under the decoded path, ignoring the query string, and without following an encoded separator out of the output directory. That also lets it serve client assets whose file names are not ASCII, which it could not before.

## 0.5.0

## 0.4.0

## 0.3.3

### Patch Changes

- f807958: Fix scaffolded app dependencies

  Generated apps pinned `@markopack/rspack` at `^0.1.0` regardless of the
  scaffold's own version, so `npm create markopack` installed a
  long-outdated toolkit. The `@markopack/*` ranges are now derived from
  the scaffold's own version (all markopack packages version together).
  `@markopack/core` is also listed explicitly: the generated `preview.mjs`
  imports its middleware directly, which only resolved by hoisting
  luck — under pnpm's strict `node_modules` it failed with
  `ERR_MODULE_NOT_FOUND`.

## 0.3.2

## 0.3.1

## 0.3.0

## 0.2.2

## 0.2.1

## 0.2.0

### Patch Changes

- 77c3491: Remove the last Vite dependencies: `@markopack/core`'s `vite/*` subpath exports are renamed (`@markopack/core/vite/types` → `@markopack/core/types`, etc.), the `Adapter` interface drops the Vite-shaped `plugins`/`viteConfig` hooks, and no markopack package depends on `vite` or `@marko/vite` anymore.

## 0.1.5

### Patch Changes

- bd99702: Add missing dependencies: `sirv` in `@markopack/rspack` (used by dev server) and `@marko/runtime-tags` in create-markopack templates (required by Marko 6 compiled output).
- bd99702: Fix static adapter preview template: serve from `dist/server/public` (not `dist/client`), remove TypeScript syntax from `.mjs` output, and serve `404.html` for unknown paths.

## 0.1.4

### Patch Changes

- c1cd7bd: Fix layout template escape and update Marko to 6.x

## 0.1.3

### Patch Changes

- 8509201: Fix layout template to use input.content and improve install progress spinner

## 0.1.2

### Patch Changes

- 02e0fbf: Fix ESM imports and improve CLI progress feedback
