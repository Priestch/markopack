import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: './src/MarkoRspackPlugin.ts',
    'marko-loader': './src/marko-loader.ts',
    'link-assets-runtime': './src/link-assets-runtime.ts',
  },
  format: ['esm', 'cjs'],
  target: 'node18',
  // node platform: the vendored compiler/runtime-tags issue runtime
  // require() calls for Node builtins (fs, path, module) from CJS-wrapped
  // scopes; without this esbuild's ESM shim turns them into "Dynamic
  // require of "fs" is not supported" at first compile.
  platform: 'node',
  dts: true,
  clean: true,
  shims: true,
  external: ['@rspack/core'],
  // The Marko compile toolchain is vendored into the loader dist on
  // purpose: the translator (@marko/runtime-tags's translator) and
  // @marko/compiler share private, semver-invisible contracts (the
  // compiler's internal file-object shape; the translator's emitted
  // imports) that only hold within one lockstep release era. A consumer
  // graph that mixes eras — its own caret ranges and peers (@marko/run,
  // @marko/vite, marko) resolving the compiler past the pinned era —
  // hands the translator a mismatched compiler instance and dies in
  // trackImportedTemplate / "Unable to access Marko File outside of a
  // compilation" (downstream markopress feedback I3). Bundling the pair
  // makes the compile unit self-contained: same-era by construction,
  // single instance of each, regardless of the host graph. The
  // runtime-tags *runtime* stays external — templates' compiled output
  // imports it by specifier and must resolve against the app.
  // Bump the vendored pair together (package.json devDependencies).
  noExternal: ['@marko/compiler', '@marko/runtime-tags'],
});
