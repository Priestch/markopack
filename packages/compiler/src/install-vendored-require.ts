// Installs a real `require` on globalThis before the vendored Marko
// toolchain (bundled via tsup noExternal) runs. The compiler reaches
// require("fs"|"path"|"module") from CJS-wrapped scopes; under the ESM
// build esbuild's shim resolves those through the global `require`,
// which Node's ESM does not provide. This module must stay the FIRST
// import of marko-loader.ts — ESM evaluates imported modules before the
// importer's body, so the global exists before any bundled scope's first
// require. (In the CJS build the native require exists and this is inert.)
import { createRequire } from 'node:module';

if (!(globalThis as { require?: unknown }).require) {
  (globalThis as { require?: NodeRequire }).require = createRequire(
    import.meta.url,
  );
}
