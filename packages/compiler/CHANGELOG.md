# @markopack/compiler

## 0.7.2

## 0.7.1

## 0.7.0

## 0.6.2

### Patch Changes

- 58784e1: Vendor the Marko compile toolchain into the loader; elide empty host browser entries

  **Vendored toolchain.** `marko-loader` now bundles `@marko/compiler` and the `@marko/runtime-tags` translator into its dist (tsup `noExternal`; both move to devDependencies, exact-pinned as a matched pair). The two share private, semver-invisible contracts that only hold within one lockstep era, and a consumer graph can silently hand the translator a mismatched compiler instance: its own caret range floats to the highest version anything else dragged into the graph (`@marko/run`, `@marko/vite`, `marko` ranges and peer auto-installs all pull the latest), splitting the compile session across two instances — `"Unable to access Marko File outside of a compilation"`, or in the contract direction `trackImportedTemplate` reading `undefined.filename`. Bundling the pair makes the compile unit self-contained: same era by construction, single instance of each, regardless of the host graph. Templates' compiled output still imports `@marko/runtime-tags` by specifier and resolves against the app — apps must keep their runtime pin era-aligned with markopack's vendored translator (see the template's pinned `@marko/runtime-tags`). The ESM build installs a real global `require` (via `createRequire`) before the bundled CJS scopes run; the package no longer claims `sideEffects: false` (the loader now genuinely has import-order-sensitive side effects).

  **Empty host entries ship no chunk.** A host-provided browser entry (the `entry` option — route-mode apps generate a placeholder `index` entry) whose initial module graph carries no client code used to ship an orphan chunk nothing referenced: no manifest listed it, no chunk imported it, and its module body tree-shook to an empty function. The zero-JS rule pages already follow now applies to host entries too — when every module in the entry's initial chunks is css, empty, or a client-free Marko program, the entry's own chunk files are elided. The emptiness check learned to see through a non-zero source size: a module whose entire file is whitespace, comments, and/or a bare `export {}` (exactly what placeholder entries are) emits nothing and counts as empty; anything else keeps the entry non-static, failing safe.

## 0.6.1

### Patch Changes

- f963267: Pin the Marko compile toolchain to a single matched era

  `@markopack/compiler` now depends on exact versions of both packages it drives — `@marko/compiler 5.43.6` and `@marko/runtime-tags 6.4.16` — instead of caret ranges. The two are released in lockstep with private, semver-invisible contracts between them:

  - the translator (shipped inside `@marko/runtime-tags`) reads the compiler's internal file shape: `file.opts.filename` up to translator 6.5.2 / compiler 5.43.6, top-level `file.filename` from translator 6.5.3 / compiler 5.44.0. A mixed pair dies in `trackImportedTemplate` with `Cannot read properties of undefined (reading 'filename')`.
  - the translator's emitted imports share a contract with the bundled runtime: `_text_mark` does not exist in `@marko/runtime-tags` 6.4.8 but is emitted by the 6.4.16 translator, so an app bundling an older runtime fails at link time (`export '_text_mark' was not found`).

  With the old ranges a fresh install resolved the compiler to 5.44.0 while the translator stayed at 6.4.16 (version reuse from an exact pin elsewhere in the graph), hitting the first contract for every new install. Exact pins on both sides make any install resolve one matched pair; the `marko` peer (`5 - 6`) is untouched. When bumping to a newer era, move both pins together — e.g. translator 6.5.3 with compiler 5.44.0 — never one at a time.

  `create-markopack` scaffolds `"@marko/runtime-tags": "6.4.16"` instead of `^6.0.0`, so a fresh app bundles the same runtime era its templates are compiled with. Apps created before this change should align their own `@marko/runtime-tags` pin to their installed `@markopack/compiler`'s when upgrading.

## 0.6.0

### Minor Changes

- fbd95fe: Ship zero JS for pages without client code

  Pages whose compiled browser program is empty apart from extracted `<style>` imports now produce no `<script>` tags at all — their entry chunks are elided from the browser build while their stylesheet links survive (upstream `@marko/run` drops the CSS along with the JS; markopack keeps it). This closes the divergence with upstream's "zero JS by default" for static pages: previously every page shipped ~5 KB (a per-page entry chunk plus a reference to the shared rspack runtime).

  The `window.Run` href bootstrap that used to be blanket-injected into every browser entry (`browserEntryImports`) is now appended per non-static browser compile by the marko-loader (`browserBootstrapModule`), so it rides the pinned marko-runtime chunk that hydrated pages load anyway. `MarkoRspackPlugin`'s `browserEntryImports` option still works for hosts that want a blanket prepend.

  Note: a host-provided browser entry that calls `Run.href` from plain (non-Marko) JavaScript and loads without any hydrated Marko component no longer gets the bootstrap implicitly — import `virtual:marko-run/runtime/client` explicitly in that entry.

## 0.5.1

## 0.5.0

### Patch Changes

- f29c13f: Update `@marko/compiler` to 5.42.14 and `@marko/runtime-tags` to 6.4.8. Verified against `@marko/run` 0.11.16 and `@rspack/core` 2.3.1.

## 0.4.0

### Minor Changes

- 2018544: Support Marko 6 lazy loading (`import X from "./x.marko" with { load: "idle" }`)

  - `@markopack/compiler`: the marko loader compiles lazily imported
    components with `entry: "load"` via the new `?load-entry` query, and
    records each one's ready id through a kind-aware `onAsset` registry
    (`__markopack_load_assets__`, separate from the page-asset registry so
    a file that is both keeps both ids). Relative imports in translator
    virtual modules (load-signal modules) are rewritten to absolute paths
    so they resolve from the flattened cache location.
  - `@markopack/compiler`: `MarkoRspackPlugin` discovers load entries from
    the registry during server compilation (filtered to modules present in
    the current build, so in-process multi-app builds can't cross-pollute),
    injects them as browser entries, and collects lazy-component css into
    a separate async bucket so pages don't eagerly link every lazy
    component's styles.
  - `@markopack/rspack`: the link-assets manifest gains entries keyed by
    ready id — `block` carries the component's stylesheet link, `defer`
    its load-entry script (`async`, since the trigger may fire long after
    parse). The browser build now uses `optimization: { runtimeChunk:
"single" }`: the ready handshake passes through module-level state in
    the dom runtime, so page entries and load entries must share one
    runtime instance instead of each inlining their own.

- fb317b6: Support `Run.href` in the browser

  `@marko/run`'s typed-link API (`Run.href("/products/$id", { params })`)
  only worked server-side under markopack: nothing defined `window.Run` in
  browser bundles, so client-side calls hit an undefined global. The
  `@marko/run` client runtime (which does `window.Run ||= { href }`) is now
  prepended to every browser entry — page entries and host entries alike —
  so hydrated code can call `Run.href` directly. The module is idempotent,
  so per-entry duplication is harmless. `virtual:marko-run/runtime/client`
  is also aliased now, matching upstream, for code that imports it
  explicitly. MarkoRspackPlugin gains a `browserEntryImports` option
  (modules prepended to every browser entry) which powers this.

### Patch Changes

- Import JS-referenced components into page browser entries so they hydrate

  The translator's `output: "hydrate"` entry compile only statically imports
  interactive components reachable through `.marko → .marko` imports. A
  component referenced by a plain JS module (e.g. a data module holding a
  component reference that a template renders via a dynamic tag) compiled
  fine server-side but never reached the browser graph — the resume payload
  referenced its template registration id, the module never executed, and
  hydration failed at runtime with `effects[i] is not a function`.

  The server compiler's entry discovery now diffs full-graph `.marko`
  reachability against the `.marko`-only closure per page entry and appends
  the difference to the browser entry's imports — ordered before the
  `?browser-entry` module, whose `init()` resolves template ids from the
  resume payload immediately. Lazy (`with { load: }`) components are
  excluded so their load entries keep working.

## 0.3.3

## 0.3.2

## 0.3.1

## 0.3.0

### Patch Changes

- 2f61bfe: Fix extracted `<style>` blocks end to end. compiler: pass `resolveVirtualDependency` for all compile outputs, not just hydrate, so styles materialize as virtual `.css`/`.scss` files instead of being silently dropped; materialized files keep their own extension. rspack: css rules now use rspack's native css modules (`type: "css/auto"`) with `output.cssFilename`/`cssChunkFilename` naming — the previous `javascript/auto` + plugin `filename` options emitted css next to js chunks under `static/js/` or failed to parse as JS; `.scss`-typed style blocks compile via sass-loader (new dependency).

## 0.2.2

## 0.2.1

## 0.2.0

### Minor Changes

- 77c3491: SSR asset injection (linkAssets) for page CSS and hydration scripts.

  Server-rendered pages now emit their browser chunks: hashed CSS `<link>` tags at the start of `<head>` and hydration `<script type="module">` tags before the hydration bootstrap — bringing markopack to parity with `@marko/vite`.

  - `marko-loader` recognizes `?server-entry` / `?browser-entry` resource queries and compiles those modules with `entry: "page"` + `linkAssets` instrumentation (hydrate output's virtual dependencies are materialized under `node_modules/.cache/markopack/virtual`)
  - `MarkoRspackPlugin` discovers page browser entries from the server compile, feeds them into the browser compiler as dynamic entries, and sequences the MultiCompiler so the browser build only starts after the server one
  - `@markopack/rspack` builds the page→assets manifest and injects it into the emitted server bundle; in dev the manifest is kept live as browser chunks are re-emitted
  - codegen fix: data passed to `next(data)` in handlers now reaches the page render context (`$global.data`)

  Also: dynamic entry names are sanitized so emitted chunks never start with `.` (e.g. `.marko-run_x.js` → `marko-run_x.js`), and `@markopack/rspack` accepts a `rspack(config, side)` callback option for per-compiler config tweaks.

## 0.1.5

## 0.1.4

### Patch Changes

- c1cd7bd: Fix layout template escape and update Marko to 6.x

## 0.1.3

### Patch Changes

- 8509201: Fix layout template to use input.content and improve install progress spinner

## 0.1.2

### Patch Changes

- 02e0fbf: Fix ESM imports and improve CLI progress feedback
