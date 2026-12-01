---
"@markopack/compiler": patch
"create-markopack": patch
---

Pin the Marko compile toolchain to a single matched era

`@markopack/compiler` now depends on exact versions of both packages it drives — `@marko/compiler 5.43.6` and `@marko/runtime-tags 6.4.16` — instead of caret ranges. The two are released in lockstep with private, semver-invisible contracts between them:

- the translator (shipped inside `@marko/runtime-tags`) reads the compiler's internal file shape: `file.opts.filename` up to translator 6.5.2 / compiler 5.43.6, top-level `file.filename` from translator 6.5.3 / compiler 5.44.0. A mixed pair dies in `trackImportedTemplate` with `Cannot read properties of undefined (reading 'filename')`.
- the translator's emitted imports share a contract with the bundled runtime: `_text_mark` does not exist in `@marko/runtime-tags` 6.4.8 but is emitted by the 6.4.16 translator, so an app bundling an older runtime fails at link time (`export '_text_mark' was not found`).

With the old ranges a fresh install resolved the compiler to 5.44.0 while the translator stayed at 6.4.16 (version reuse from an exact pin elsewhere in the graph), hitting the first contract for every new install. Exact pins on both sides make any install resolve one matched pair; the `marko` peer (`5 - 6`) is untouched. When bumping to a newer era, move both pins together — e.g. translator 6.5.3 with compiler 5.44.0 — never one at a time.

`create-markopack` scaffolds `"@marko/runtime-tags": "6.4.16"` instead of `^6.0.0`, so a fresh app bundles the same runtime era its templates are compiled with. Apps created before this change should align their own `@marko/runtime-tags` pin to their installed `@markopack/compiler`'s when upgrading.
