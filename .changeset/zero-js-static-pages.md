---
"@markopack/compiler": minor
"@markopack/rspack": minor
---

Ship zero JS for pages without client code

Pages whose compiled browser program is empty apart from extracted `<style>` imports now produce no `<script>` tags at all — their entry chunks are elided from the browser build while their stylesheet links survive (upstream `@marko/run` drops the CSS along with the JS; markopack keeps it). This closes the divergence with upstream's "zero JS by default" for static pages: previously every page shipped ~5 KB (a per-page entry chunk plus a reference to the shared rspack runtime).

The `window.Run` href bootstrap that used to be blanket-injected into every browser entry (`browserEntryImports`) is now appended per non-static browser compile by the marko-loader (`browserBootstrapModule`), so it rides the pinned marko-runtime chunk that hydrated pages load anyway. `MarkoRspackPlugin`'s `browserEntryImports` option still works for hosts that want a blanket prepend.

Note: a host-provided browser entry that calls `Run.href` from plain (non-Marko) JavaScript and loads without any hydrated Marko component no longer gets the bootstrap implicitly — import `virtual:marko-run/runtime/client` explicitly in that entry.
