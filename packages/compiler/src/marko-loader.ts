// Must precede the vendored-toolchain imports: it installs the
// globalThis.require the bundled CJS scopes need (see the module).
import './install-vendored-require.js';

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import * as bundledMarkoCompiler from '@marko/compiler';
import bundledTranslator from '@marko/runtime-tags/translator';
import type { LoaderContext } from '@rspack/core';

interface MarkoLoaderOptions {
  compiler?: string;
  translator?: string;
  modules?: 'esm' | 'cjs';
  output?: 'html' | 'dom' | 'hydrate';
  babelConfig?: Record<string, unknown>;
  virtualFiles?: boolean;
  sourceMaps?: boolean;
  /**
   * Module specifier appended to browser-side Marko compiles that have
   * their own client code (page browser-entries, components,
   * load-entries). Programs whose output is solely extracted `<style>`
   * imports and `.marko` imports — static pages and `.marko-run` page
   * wrappers — get nothing, so pages without client code ship zero JS.
   * Used to bootstrap globals that hydrated code relies on, e.g.
   * @marko/run's `window.Run`.
   */
  runClientBootstrap?: string;
}

// The linkAssets runtime module sits next to the compiled loader.
const linkAssetsRuntimePath = fileURLToPath(
  new URL('./link-assets-runtime.js', import.meta.url),
);

// Page asset ids (filename → templateId) recorded by the compiler's
// onAsset callback. Loaders and the build orchestrator share this via
// globalThis so the manifest can map browser chunks back to pages even
// across ESM/CJS module instances.
const ASSET_ID_REGISTRY = (globalThis as any).__markopack_page_assets__ ??=
  new Map<string, string>();

// Ready ids (filename → readyId) of lazily imported components
// (`with { load: ... }`), recorded by onAsset("load", ...). Separate from
// the page registry so a file that is both a route page and a lazy target
// can't have its templateId clobbered by its readyId.
const LOAD_ASSET_REGISTRY = (globalThis as any).__markopack_load_assets__ ??=
  new Map<string, string>();

// Browser-side Marko compiles (filename → whether the program has its own
// client code), recorded by the marko-loader via globalThis so the plugin
// and loader share one map across ESM/CJS module instances. "Own client
// code" = compiled output that is not solely extracted-<style> imports and
// imports of other .marko files — page wrappers (`.marko-run/*.marko`)
// fall in that aggregator category, pulling in the page template for its
// styles even when nothing hydrates. The plugin combines these flags over
// each page entry's initial module graph to decide JS elision.
const BROWSER_MARKO_CLIENT_CODE: Map<string, boolean> = ((globalThis as any)
  .__markopack_browser_marko_client_code__ ??= new Map<string, boolean>());

function onAsset(kind: string, filename: string, assetId: string): void {
  if (kind === 'load') {
    LOAD_ASSET_REGISTRY.set(filename, assetId);
  } else {
    ASSET_ID_REGISTRY.set(filename, assetId);
  }
}

/**
 * The translator splits hydrate output into per-boundary virtual modules
 * (dep.code + dep.virtualPath). Vite serves these from an in-memory
 * registry; rspack has no per-module virtual resolution from a loader, so
 * materialize them as real files under node_modules/.cache and hand rspack
 * the absolute path. Files are rewritten on every compile, so watch rebuilds
 * pick up new content.
 */
function makeResolveVirtualDependency(root: string) {
  const virtualDir = path.join(
    root,
    'node_modules',
    '.cache',
    'markopack',
    'virtual',
  );

  return (from: string, dep: { virtualPath: string; code: string }) => {
    const fromId = path
      .relative(root, from)
      .replace(/[^a-z0-9_.-]+/gi, '_')
      .replace(/^_+|_+$/g, '');
    const name = `${fromId}__${dep.virtualPath.replace(
      /[^a-z0-9_.-]+/gi,
      '_',
    )}${path.extname(dep.virtualPath) ? '' : '.js'}`;
    const file = path.join(virtualDir, name);
    fs.mkdirSync(virtualDir, { recursive: true });
    // The translator emits relative imports resolved against the virtual
    // path's directory (e.g. a load-signal module importing its component
    // as "./x.marko" next to where virtualPath points). The flattened
    // cache file lives elsewhere, so rewrite relative specifiers to
    // absolute paths before writing.
    const virtualModuleDir = path.dirname(
      path.resolve(path.dirname(from), dep.virtualPath),
    );
    const code = dep.code.replace(
      /(from\s*|import\s*\(\s*|import\s+)("|')((?:\.\.?\/)[^"']+)\2/g,
      (_m, prefix: string, quote: string, specifier: string) =>
        `${prefix}${quote}${path.join(virtualModuleDir, specifier)}${quote}`,
    );
    fs.writeFileSync(file, code);
    return file;
  };
}

export default function markoLoader(
  this: LoaderContext<MarkoLoaderOptions>,
  _source: string,
): void {
  const callback = this.async();
  const options = this.getOptions() || {};

  const filename = this.resourcePath;
  const query = this.resourceQuery || '';
  const isServerEntry = /^\?server-entry/.test(query);
  const isBrowserEntry = /^\?browser-entry/.test(query);
  const isLoadEntry = /^\?load-entry/.test(query);

  // Route page entries compile with `entry: "page"` so the translator wraps
  // them with asset-flushing code (server) or builds the page's DOM output
  // (browser). `?load-entry` compiles a lazily imported component with
  // `entry: "load"`: a tiny module that dynamic-imports the component and
  // signals the hydration runtime via ready(readyId). `linkAssets` is passed
  // for all compiles so that templates containing <head> emit the flush
  // marker and load-triggered components stay instrumented.
  const isServer = !isBrowserEntry;
  const outputFormat = isBrowserEntry
    ? 'hydrate'
    : isServerEntry
      ? 'html'
      : isLoadEntry
        ? 'dom'
        : options.output || 'dom';

  const compilerPath = options.compiler;
  const translator = options.translator || bundledTranslator;

  // Extracted <style> blocks surface as `.css` virtual dependencies,
  // materialized under node_modules/.cache by this resolver. (Tracking the
  // resolved files per-compile does NOT work for classification: the
  // translator caches style-dep resolutions per file, so a browser-entry
  // compile can emit an import resolved by an earlier server-side compile
  // in the same process without invoking this callback — classify by the
  // import's resolved extension instead, below.)
  const resolveVirtualDependency = makeResolveVirtualDependency(
    (this as { root?: string }).root || process.cwd(),
  );

  Promise.resolve()
    .then(async () => {
      if (!compilerPath) {
        return bundledMarkoCompiler;
      }

      const compilerDir = path.dirname(compilerPath);
      const traversePatchPath = path.join(compilerDir, 'babel-types/traverse/patch.js');
      await import(pathToFileURL(traversePatchPath).href);
      return import(pathToFileURL(compilerPath).href);
    })
    .then((markoCompiler) =>
      markoCompiler.compileFile(filename, {
        translator,
        modules: options.modules || 'esm',
        output: outputFormat,
        ...(isServer || isBrowserEntry
          ? { linkAssets: { runtime: linkAssetsRuntimePath, onAsset } }
          : {}),
        ...((isServerEntry || isBrowserEntry) ? { entry: 'page' as const } : {}),
        ...(isLoadEntry ? { entry: 'load' as const } : {}),
        // All outputs: the translator reports virtual dependencies through
        // this callback — hydrate boundaries (browser), and extracted
        // <style> blocks as `<file>.marko.css` deps (any output). Without
        // it styles are silently dropped (no import is emitted). `root`
        // exists at runtime but is missing from rspack's LoaderContext
        // typings.
        resolveVirtualDependency,
        ...(options.babelConfig ? { babelConfig: options.babelConfig } : {}),
        sourceMaps: options.sourceMaps ?? false,
        writeVersionComment: false,
        fileSystem: fs,
      }),
    )
    .then((result) => {
      let code = result.code;
      const map = result.map as Parameters<typeof callback>[2];

      // Classify the program. "Own client code" is what remains after
      // stripping: (a) bare import statements whose resolved target is a
      // `.css` file — extracted <style> blocks, which the translator
      // relativizes against the importing
      // file, so match by resolved target, not literal string — and
      // (b) import/export-from statements whose specifier is a `.marko`
      // file — aggregators (`.marko-run` page wrappers import the page
      // template to carry its styles) execute nothing themselves; any
      // imported template with client code gets the bootstrap appended on
      // its own compile and evaluates first as a dependency. The regexes
      // below cannot match into function bodies, and only whole
      // statements are removed, so real code is never stripped — a
      // misclassification here fails toward "has client code", i.e.
      // toward shipping JS, never toward dropping it.
      const cssImportRe = /import\s*(["'])([^"']+)\1\s*;/g;
      const markoImportRe =
        /(?:import|export)\s+(?:[^;'"]*?from\s*)?(["'])([^"']+\.marko)\1\s*;/g;
      const resolveSpec = (spec: string) =>
        path.isAbsolute(spec)
          ? spec
          : path.resolve(path.dirname(filename), spec);
      let rest = code.replace(
        cssImportRe,
        (full: string, _q: string, spec: string) =>
          /\.css$/i.test(resolveSpec(spec)) ? '' : full,
      );
      rest = rest.replace(
        markoImportRe,
        (full: string, _q: string, spec: string) =>
          resolveSpec(spec).endsWith('.marko') ? '' : full,
      );
      const hasClientCode = rest.trim() !== '';

      // Record the flag for every browser-side compile — the plugin folds
      // these over each page entry's initial module graph (a wrapper alone
      // tells nothing: it aggregates the page template). Watch rebuilds
      // re-run this loader on changed files, keeping the map accurate.
      const isBrowserSide = isBrowserEntry || outputFormat === 'dom';
      if (isBrowserSide) {
        BROWSER_MARKO_CLIENT_CODE.set(filename, hasClientCode);
      }

      // Bootstrap globals for hydrated code (e.g. @marko/run's
      // `window.Run`): appended only to compiles with their own client
      // code — the module is shared, so it lands in the pinned
      // marko-runtime chunk every hydrated page loads. ES imports hoist,
      // so appending is equivalent to prepending but leaves existing
      // source map line offsets untouched (same trick upstream's vite
      // transform uses). Static programs and aggregators get nothing —
      // their dependencies carry the bootstrap when it is needed. Server
      // (html) compiles are excluded: the specifier only resolves in the
      // web config.
      if (isBrowserSide && hasClientCode && options.runClientBootstrap) {
        code += `\nimport ${JSON.stringify(options.runClientBootstrap)};\n`;
      }

      if (process.env.MARKOPACK_DEBUG && isBrowserSide) {
        console.error(
          `[marko-loader:debug] ${filename} clientCode=${hasClientCode} rest=${JSON.stringify(rest.slice(0, 400))}`,
        );
      }

      callback(null, code, map);
    })
    .catch((err) => {
      callback(err as Error);
    });
}
