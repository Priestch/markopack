import { fileURLToPath } from 'node:url';

import { sources } from '@rspack/core';
import type {
  Compilation as CompilationType,
  Compiler as CompilerType,
  Configuration,
  Module,
} from '@rspack/core';
import moduleName from './helpers/module-name.js';

interface ResolvablePromise<T> extends Promise<T> {
  resolve(value: T): void;
}

declare module '@rspack/core' {
  interface Compiler {
    watching?: Compiler['watching'];
    markoAssetsPending?: ResolvablePromise<void>;
  }
}

export interface MarkoPluginOptions {
  isBrowser?: boolean;
  runtimeId?: string;
  compiler?: string;
  translator?: string;
  modules?: 'esm' | 'cjs';
  sourceMaps?: boolean;
  babelConfig?: Record<string, unknown>;
  /** Direct entry points — bypasses setup() API when provided. */
  entries?: { web?: Configuration['entry']; node?: Configuration['entry'] };
  /**
   * Modules prepended to every browser entry's import list (page entries
   * and host-provided entries, not lazy load entries — those load after a
   * page entry has already run them). Used to bootstrap globals that
   * hydrated code relies on, e.g. @marko/run's `window.Run`.
   *
   * Blanket by design: prefer `browserBootstrapModule`, which the loader
   * applies only to non-static browser compiles so pages without client
   * code ship zero JS.
   */
  browserEntryImports?: string[];
  /**
   * Module specifier appended by the marko-loader to browser-side Marko
   * compiles that have their own client code (page browser-entries,
   * components, load-entries). Programs whose output is solely extracted
   * `<style>` imports and `.marko` imports — static pages and wrappers —
   * get nothing, so pages without client code ship zero JS (their entry
   * chunks and script tags are elided).
   * The module itself is shared, so it is extracted into the pinned
   * marko-runtime chunk and evaluated before any hydrated code.
   */
  browserBootstrapModule?: string;
}

// Browser-side Marko compile flags (filename → has own client code) —
// recorded by the marko-loader via globalThis so the plugin and loader
// share one map across ESM/CJS module instances. Folded over each page
// entry's initial module graph to decide JS elision for pages without
// client code (see isStaticEntry in applyBrowser).
const BROWSER_MARKO_CLIENT_CODE: Map<string, boolean> = ((globalThis as any)
  .__markopack_browser_marko_client_code__ ??= new Map<string, boolean>());

// A module whose entire source is whitespace, comments, and/or a bare
// `export {}` emits nothing after tree-shaking — the placeholder browser
// entry route-mode apps generate is exactly this. Used by
// entryGraphIsStatic so such an entry elides like a client-free page.
const EMPTY_MODULE_SOURCE =
  /^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/|export\s*\{\s*\}\s*;?)*$/;

function readFileOrNull(file: string): string | null {
  try {
    // Host entries are plain files on the build machine (no virtual
    // loaders in front of them); a miss just fails the emptiness check.
    return require('node:fs').readFileSync(file, 'utf8') as string;
  } catch {
    return null;
  }
}

export default class MarkoRspackPlugin {
  private options: MarkoPluginOptions;
  private serverCompiler: CompilerType | null = null;
  private browserCompilers: CompilerType[] = [];
  private clientEntries: Record<string, string> = {};
  /** Names of host-provided static browser entries (the `entries`/`entry`
   * option) — checked for emptiness like page entries (orphan-chunk
   * elision; see isStaticEntry in applyBrowser). */
  private hostEntries = new Set<string>();
  /**
   * Per page entry: extra .marko modules the browser entry must import for
   * hydration — components reachable only through non-.marko modules, which
   * the translator's hydrate emit cannot see (see finishModules note).
   */
  private clientHydrateImports: Record<string, string[]> = {};
  private loadEntries: Record<string, { file: string; readyId: string }> = {};
  private clientAssets: Record<
    string,
    Record<string, Record<string, string[]>>
  > = {};
  private _api: any | null = null;
  private entriesReady: ResolvablePromise<void>;
  private previousClientAssetsJson = '';
  private needsManifestSync = false;

  constructor(options: MarkoPluginOptions = {}) {
    this.options = { ...options };

    if (this.options.runtimeId) {
      this.options.runtimeId = this.normalizeRuntimeId(this.options.runtimeId);
    }

    this.entriesReady = this.createDeferredPromise<void>();
  }

  browserApply(compiler: CompilerType) {
    this.browserCompilers.push(compiler);
    // Host-provided static browser entries, by name — the only entries
    // outside the page/load discovery flow. Recorded for the empty-entry
    // elision: such an entry whose initial graph carries no client code
    // ships an orphan chunk nothing references (route-mode placeholder
    // `index`), so its verdict is checked like a page's.
    const staticEntries = this.getEntryPoints(compiler) || {};
    for (const name of Object.keys(staticEntries)) {
      this.hostEntries.add(name);
    }
    this.setupRules(compiler);
    // applyBrowser installs an async entry that merges the static entry with
    // the page entries discovered on the server compiler — it must run last
    // so nothing overwrites it.
    this.applyBrowser(compiler);
  }

  serverApply(compiler: CompilerType) {
    this.serverCompiler = compiler;
    this.setupRules(compiler);
    this.applyServer(compiler);
    compiler.options.entry = this.getEntryPoints(compiler) as NonNullable<
      CompilerType['options']['entry']
    >;
  }

  applyDependencies(multiCompiler: CompilerType, isWatch: boolean) {
    if (isWatch) {
      this.entriesReady = this.createDeferredPromise<void>();
      return;
    }

    // Sequencing matters even before any page entries are discovered: the
    // server compiler populates the browser's dynamic entries during its
    // build, so the browser compiler must not start until the server one
    // has finished.
    if (
      this.serverCompiler &&
      this.browserCompilers.length &&
      typeof (multiCompiler as any).setDependencies === 'function'
    ) {
      const serverName = this.serverCompiler.options.name;
      if (serverName) {
        for (const browserCompiler of this.browserCompilers) {
          (multiCompiler as any).setDependencies(browserCompiler, [serverName]);
        }
      }
    }
  }

  get entriesReadyPromise() {
    return this.entriesReady;
  }

  /** Page entry modules discovered on the server compiler (id → resource with ?browser-entry). */
  get discoveredClientEntries(): Record<string, string> {
    return this.clientEntries;
  }

  /** Lazy-component load entries discovered on the server compiler
   * (browser entry name → component file + its readyId). */
  get discoveredLoadEntries(): Record<string, { file: string; readyId: string }> {
    return this.loadEntries;
  }

  /** Browser compilation output files per entry (compiler name → entry id → files by extension). */
  get collectedClientAssets(): Record<
    string,
    Record<string, Record<string, string[]>>
  > {
    return this.clientAssets;
  }

  setup(api: any) {
    this._api = api;
  }

  private getEntryPoints(compiler: CompilerType): Configuration['entry'] {
    if (this.options.entries) {
      const targets = Array.isArray(compiler.options.target)
        ? compiler.options.target
        : [compiler.options.target];
      const isNode = targets.includes('node');
      return (isNode ? this.options.entries.node : this.options.entries.web) || { index: { import: [] } };
    }

    if (!this._api) {
      throw new Error('Plugin API not initialized — call setup() first or provide entries');
    }

    const config = this._api.getConfig();
    const environments = config.environments || {};
    const source = config.source || {};

    if (environments.node && environments.web) {
      if (compiler.options.target === 'node') {
        return environments.node.source?.entry || { index: { import: [] } };
      }

      return environments.web.source?.entry || { index: { import: [] } };
    }

    if (environments.node) {
      return environments.node.source?.entry || { index: { import: [] } };
    }

    if (environments.web) {
      return environments.web.source?.entry || { index: { import: [] } };
    }

    return source.entry || { index: { import: [] } };
  }

  private setupRules(compiler: CompilerType) {
    const target = compiler.options.target;
    const isBrowser =
      target === 'web' || (Array.isArray(target) && target.includes('web'));
    const loaderPath = fileURLToPath(
      new URL('../dist/marko-loader.js', import.meta.url),
    );
    const loaderOptions = {
      ...(this.options.compiler ? { compiler: this.options.compiler } : {}),
      ...(this.options.translator
        ? { translator: this.options.translator }
        : {}),
      ...(this.options.modules ? { modules: this.options.modules } : {}),
      output: isBrowser ? 'dom' : 'html',
      sourceMaps: this.options.sourceMaps ?? false,
      ...(this.options.babelConfig
        ? { babelConfig: this.options.babelConfig }
        : {}),
      ...(isBrowser && this.options.browserBootstrapModule
        ? { runClientBootstrap: this.options.browserBootstrapModule }
        : {}),
    };

    compiler.options.module = compiler.options.module || { rules: [] };
    compiler.options.module.rules = compiler.options.module.rules || [];

    // The `.marko` rule lives only here: loaders/compiler options (and the
    // ?server-entry / ?browser-entry query semantics) are owned by the
    // plugin, so host configs must not mount a second rule — every matching
    // rule runs, which would compile each file twice and let dead options
    // shadow these.
    compiler.options.module.rules.push({
      test: /\.marko$/,
      type: 'javascript/auto',
      use: [
        {
          loader: loaderPath,
          options: loaderOptions,
        },
      ],
    });
  }

  private applyServer(compiler: CompilerType) {
    compiler.hooks.thisCompilation.tap(
      'MarkoRspackServer',
      (compilation: CompilationType) => {
        this.entriesReady = this.createDeferredPromise<void>();

        if (!this.options.runtimeId && compilation.outputOptions.uniqueName) {
          this.options.runtimeId = this.normalizeRuntimeId(
            compilation.outputOptions.uniqueName,
          );
        }

        compilation.hooks.finishModules.tap(
          'MarkoRspackServer:finishModules',
          (modules: Iterable<Module>) => {
            let hasChangedEntries = false;
            const removedEntryIds = new Set(Object.keys(this.clientEntries));
            // Server entry modules by filename — the seeds for the
            // hydrate-import reachability diff below.
            const entryModules = new Map<string, Module>();
            // Every .marko file in this compilation — used to filter the
            // process-global load registry down to this app's lazy
            // components (the registry only grows and accumulates across
            // multiple in-process builds).
            const moduleFiles = new Set<string>();

            for (const mod of modules) {
              const resource = (mod as Module & { resource?: string }).resource;
              if (!resource) {
                continue;
              }

              if (resource.endsWith('.marko?server-entry')) {
                this.needsManifestSync = true;
                const filename = resource.replace(/\?server-entry$/, '');
                moduleFiles.add(filename);
                entryModules.set(filename, mod);
                // Entry names become output filenames — strip leading dots
                // (e.g. ".marko-run" parent dir) that static hosts treat as
                // hidden files.
                const entryTemplateId = moduleName(filename).replace(/^\.+/, '');

                if (!removedEntryIds.delete(entryTemplateId)) {
                  hasChangedEntries = true;
                  this.clientEntries[entryTemplateId] =
                    `${filename}?browser-entry`;
                }
              } else if (/\.marko(\?.*)?$/.test(resource)) {
                moduleFiles.add(resource.replace(/\?.*$/, ''));
              }
            }

            // Hydrate-emit blind spot: the translator's `output: "hydrate"`
            // entry compile only imports interactive components reachable
            // through `.marko → .marko` imports (its cross-file analysis
            // domain). A component referenced by a plain JS module (e.g. a
            // data module holding a component reference that a template
            // renders via a dynamic tag) compiles fine server-side but never
            // reaches the browser graph — hydration then fails at runtime
            // ("effects[i] is not a function", the resume payload references
            // module effects that were never registered).
            //
            // Fix: per page entry, diff full-graph .marko reachability
            // against the .marko-only closure, and append the difference to
            // the browser entry's imports. Their `output: "dom"` compiles
            // register the hydration the resume payload expects — the same
            // mechanism as a component statically used inside a template.
            // Lazy (`with { load: }`) components are excluded: they hydrate
            // through their load entry, and eager import would defeat them.
            const lazyFiles = new Set(
              Object.values(this.loadEntries).map(({ file }) => file),
            );
            for (const [filename, entryModule] of entryModules) {
              const entryTemplateId = moduleName(filename).replace(/^\.+/, '');
              const markoOnly = reachableMarko(
                compilation,
                entryModule,
                true,
              );
              const full = reachableMarko(compilation, entryModule, false);
              const missed = [...full]
                .filter(
                  (file) =>
                    file !== filename &&
                    !markoOnly.has(file) &&
                    !lazyFiles.has(file),
                )
                .sort();

              const previous = this.clientHydrateImports[entryTemplateId];
              const changedImports =
                previous === undefined ||
                previous.length !== missed.length ||
                previous.some((file, i) => file !== missed[i]);
              if (changedImports) {
                hasChangedEntries = true;
                if (missed.length) {
                  this.clientHydrateImports[entryTemplateId] = missed;
                } else {
                  delete this.clientHydrateImports[entryTemplateId];
                }
              }
            }

            // Lazy-component load entries: the loader recorded readyIds for
            // every `with { load: ... }` import during compilation. Each
            // becomes a browser entry compiled with `entry: "load"` whose
            // chunk, when loaded, imports the component and signals
            // ready(readyId) to unblock hydration of its subtree.
            const loadRegistry: Map<string, string> | undefined = (
              globalThis as any
            ).__markopack_load_assets__;
            const removedLoadIds = new Set(Object.keys(this.loadEntries));
            if (loadRegistry) {
              for (const [file, readyId] of loadRegistry) {
                if (!moduleFiles.has(file)) {
                  continue; // stale or from another app in this process
                }

                const entryName =
                  moduleName(file).replace(/^\.+/, '') + '_load';
                if (!removedLoadIds.delete(entryName)) {
                  hasChangedEntries = true;
                }
                this.loadEntries[entryName] = { file, readyId };
              }
            }
            for (const removedLoadId of removedLoadIds) {
              hasChangedEntries = true;
              delete this.loadEntries[removedLoadId];
              for (const compilerName in this.clientAssets) {
                delete this.clientAssets[compilerName][removedLoadId];
              }
            }

            for (const removedEntryId of removedEntryIds) {
              hasChangedEntries = true;
              delete this.clientEntries[removedEntryId];
              delete this.clientHydrateImports[removedEntryId];
              for (const compilerName in this.clientAssets) {
                delete this.clientAssets[compilerName][removedEntryId];
              }
            }

            if (hasChangedEntries) {
              for (const browserCompiler of this.browserCompilers) {
                browserCompiler.watching?.invalidate();
              }
            }

            this.entriesReady.resolve();
          },
        );
      },
    );
  }

  private applyBrowser(compiler: CompilerType) {
    const compilerName = compiler.options.name || 'default';
    const entryOption = compiler.options.entry;

    compiler.options.entry = async () => {
      if (this.needsManifestSync && this.serverCompiler?.watching) {
        await this.entriesReady;
      }

      const entryImports = this.options.browserEntryImports ?? [];
      const normalizedEntries: Record<string, { import: string[] }> = {};
      for (const key in this.clientEntries) {
        normalizedEntries[key] = {
          // Hydrate imports must run BEFORE the ?browser-entry module: its
          // init() resolves template ids from the resume payload against the
          // registration table, so a component module executing after init
          // registers too late ("effects[i] is not a function").
          import: [
            ...entryImports,
            ...(this.clientHydrateImports[key] ?? []),
            this.clientEntries[key],
          ],
        };
      }
      for (const [name, { file }] of Object.entries(this.loadEntries)) {
        normalizedEntries[name] = { import: [`${file}?load-entry`] };
      }

      if (typeof entryOption === 'function') {
        const currentEntry = await entryOption();
        return { ...this.prependEntryImports(currentEntry), ...normalizedEntries };
      }

      if (typeof entryOption === 'object' && !Array.isArray(entryOption)) {
        return { ...this.prependEntryImports(entryOption), ...normalizedEntries };
      }

      return normalizedEntries;
    };

    compiler.hooks.make.tap(
      'MarkoRspackBrowser',
      (compilation: CompilationType) => {
        const pendingAssets = this.createDeferredPromise<void>();
        compiler.markoAssetsPending = pendingAssets;

        compilation.hooks.afterProcessAssets.tap(
          'MarkoRspackBrowser:afterProcessAssets',
          () => {
            for (const [entryName, entrypoint] of compilation.entrypoints) {
              const assetsByType: Record<string, string[]> = {};

              // Static page (no client JS): a page entry is static when
              // EVERY module in its initial chunks is either css, an empty
              // module, or a Marko program the loader classified as
              // client-code-free (aggregators like `.marko-run` page
              // wrappers count as client-code-free — they only pull in the
              // page template, whose own flag settles the question). For
              // such pages the entry's own chunk files are deleted,
              // nothing JS is listed for the page manifest (so no
              // <script> tags render), and stylesheet links survive. The
              // shared runtime chunk is only unlisted, never deleted —
              // other entries still load it.
              //
              // The same emptiness rule applies to host-provided static
              // entries (the `entry` option, e.g. a route-mode app's
              // placeholder `index` entry): an entry whose initial graph
              // carries no client code is dead weight — no manifest lists
              // it and nothing imports it — so its chunk is deleted
              // rather than shipped orphaned. An entry a host genuinely
              // initializes from (its graph has real modules) is never
              // static, so a real app entry is unaffected.
              const entryResource = this.clientEntries[entryName];
              const isStaticEntry =
                (entryResource !== undefined ||
                  this.hostEntries.has(entryName)) &&
                this.entryGraphIsStatic(compilation, entrypoint);

              for (const chunk of entrypoint.chunks) {
                // A chunk shared with another entrypoint must never lose its
                // files — only this entry's listing is elided. (A static
                // page's own chunks carry nothing but empty modules and
                // css, so an exclusively-owned js chunk is dead weight.)
                let sharedWithOtherEntry = false;
                if (isStaticEntry) {
                  for (const [otherName, otherEntrypoint] of compilation
                    .entrypoints) {
                    if (otherName !== entryName &&
                        otherEntrypoint.chunks.includes(chunk)) {
                      sharedWithOtherEntry = true;
                      break;
                    }
                  }
                }

                for (const file of chunk.files) {
                  const asset = compilation.getAsset(file);
                  if (!asset) {
                    continue;
                  }

                  const source = asset.source;
                  if (
                    source instanceof sources.RawSource &&
                    source.buffer().length === 0
                  ) {
                    compilation.deleteAsset(file);
                    continue;
                  }

                  const ext = file.split('.').pop() || '';

                  if (isStaticEntry && ext !== 'css') {
                    if (
                      !sharedWithOtherEntry &&
                      !(chunk as unknown as { hasRuntime?: () => boolean }).hasRuntime?.()
                    ) {
                      compilation.deleteAsset(file);
                    }
                    continue;
                  }

                  const type = assetsByType[ext] || [];
                  assetsByType[ext] = type;
                  type.push(file);
                }

                // CSS reachable only through async chunks — e.g. a lazy
                // component's styles, which its load entry pulls via
                // import(). Kept in a separate bucket: page manifests read
                // only the initial `css` list so lazy-component CSS is
                // never eagerly linked from a page's <head>.
                const asyncCss =
                  assetsByType.asyncCss ?? (assetsByType.asyncCss = []);
                for (const asyncChunk of chunk.getAllAsyncChunks()) {
                  for (const file of asyncChunk.files) {
                    if (file.endsWith('.css') && !asyncCss.includes(file)) {
                      asyncCss.push(file);
                    }
                  }
                }
              }

              const buildAssets = this.clientAssets[compilerName] || {};
              this.clientAssets[compilerName] = buildAssets;
              buildAssets[entryName] = assetsByType;
            }

            if (this.needsManifestSync && this.serverCompiler) {
              const assetsJson = JSON.stringify(this.clientAssets);
              if (assetsJson !== this.previousClientAssetsJson) {
                this.previousClientAssetsJson = assetsJson;
                this.serverCompiler.watching?.invalidate();
              }
            }

            pendingAssets.resolve();
          },
        );
      },
    );
  }

  /**
   * Whether every module in the entrypoint's initial chunks is free of
   * client code: css modules, empty modules, and Marko programs the
   * marko-loader flagged as client-code-free (own output empty apart from
   * extracted `<style>` and `.marko` imports). Any real JavaScript module
   * (runtime-tags, helpers, components with handlers) or flagged Marko
   * program makes the entry non-static. Async chunks are not considered —
   * a static page has no reason to load any, and one that dynamically
   * imports client code has it in its own program anyway.
   */
  private entryGraphIsStatic(
    compilation: CompilationType,
    entrypoint: { chunks: readonly unknown[] },
  ): boolean {
    let debugModules: string[] | undefined = process.env.MARKOPACK_DEBUG
      ? []
      : undefined;
    let verdict = true;
    // Modules-per-chunk lives on the compilation's chunkGraph (not on the
    // chunk) in rspack/webpack's split-chunks world.
    const chunkGraph = (
      compilation as unknown as {
        chunkGraph: { getChunkModules: (chunk: unknown) => unknown[] };
      }
    ).chunkGraph;
    for (const chunk of entrypoint.chunks) {
      const c = chunk as {
        hasRuntime?: () => boolean;
      };
      if (c.hasRuntime?.()) {
        continue; // shared rspack runtime — no user modules
      }
      for (const module of chunkGraph.getChunkModules(chunk)) {
        const { resource, type } = module as {
          resource?: string;
          type?: string;
        };
        debugModules?.push(
          `${type ?? '?'} ${resource ?? '<no-resource>'} size=${(module as { size: () => number }).size?.() ?? '?'}`,
        );
        if (type?.startsWith('css')) {
          continue;
        }
        // Module resources carry their query (e.g. `+page.marko?browser-entry`)
        // — the loader's flags are keyed by the bare path.
        if (resource?.replace(/\?.*$/, '').endsWith('.marko')) {
          if (
            BROWSER_MARKO_CLIENT_CODE.get(resource.replace(/\?.*$/, '')) !==
            false
          ) {
            verdict = false; // has client code (or unclassified — fail safe)
          }
          continue;
        }
        if ((module as { size: () => number }).size() > 0) {
          // A non-zero source size does not mean emitted code: a
          // semantically empty module — comments plus a bare `export {}`
          // (the route-mode placeholder entry apps generate) — tree-shakes
          // to nothing. Its file source is the reliable signal (the
          // module went through no loader). Anything that does not match
          // stays non-static, so the check fails safe.
          const source = resource ? readFileOrNull(resource) : null;
          if (!source || !EMPTY_MODULE_SOURCE.test(source)) {
            verdict = false; // real JavaScript in the initial graph
          }
        }
      }
    }
    if (debugModules) {
      console.error(
        `[markopack:entryGraph] static=${verdict} modules=${JSON.stringify(debugModules)}`,
      );
    }
    return verdict;
  }

  /**
   * Prepends `browserEntryImports` to every host-provided browser entry,
   * normalizing shorthand forms (string, string[]) along the way. Returns
   * the input untouched when the option is not set.
   */
  private prependEntryImports<T extends object>(entries: T): T {
    const prefix = this.options.browserEntryImports;
    if (!prefix?.length) return entries;

    const result = { ...entries } as Record<string, unknown>;
    for (const name of Object.keys(result)) {
      const desc = result[name];
      if (typeof desc === 'string') {
        result[name] = { import: [...prefix, desc] };
      } else if (Array.isArray(desc)) {
        result[name] = { import: [...prefix, ...desc] };
      } else if (desc && typeof desc === 'object') {
        const { import: imports, ...rest } = desc as {
          import?: unknown;
          [key: string]: unknown;
        };
        result[name] = {
          ...rest,
          import: [...prefix, ...(Array.isArray(imports) ? imports : [])],
        };
      }
    }
    return result as T;
  }

  private normalizeRuntimeId(id: string): string {
    return id.replace(/[^a-zA-Z0-9_]/g, '_');
  }

  private createDeferredPromise<T>(): Promise<T> & {
    resolve: (value: T) => void;
  } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    }) as Promise<T> & { resolve: (value: T) => void };
    promise.resolve = resolve;
    return promise;
  }

  private sortKeys<T>(obj: T): T {
    if (typeof obj !== 'object' || obj === null) {
      return obj;
    }

    if (Array.isArray(obj)) {
      return obj.map((item) => this.sortKeys(item)) as T;
    }

    const entries = obj as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(entries).sort()) {
      result[key] = this.sortKeys(entries[key]);
    }

    return result as T;
  }
}

/**
 * Collect the .marko modules reachable from a seed module over the server
 * module graph. `markoOnly` restricts edges to `.marko → .marko` imports —
 * the translator's cross-file analysis domain (what its hydrate emit can
 * discover on its own). The full walk follows every edge, capturing
 * components referenced through plain JS modules.
 */
function reachableMarko(
  compilation: CompilationType,
  seed: Module,
  markoOnly: boolean,
): Set<string> {
  const graph = compilation.moduleGraph;
  const isMarkoResource = (resource?: string) =>
    !!resource && /\.marko(\?.*)?$/.test(resource);
  const resourceOf = (m: Module | null | undefined) =>
    (m as Module & { resource?: string } | null | undefined)?.resource;
  const seenModules = new Set<Module>();
  const files = new Set<string>();
  const queue: Module[] = [seed];
  seenModules.add(seed);

  while (queue.length) {
    const current = queue.shift()!;
    let outgoing: Iterable<any>;
    try {
      outgoing = graph.getOutgoingConnections(current);
    } catch {
      continue;
    }
    for (const connection of outgoing) {
      const target = connection.module as Module | null;
      if (!target || seenModules.has(target)) continue;
      // In watch rebuilds stale connections linger on the graph — only
      // follow edges the compilation still considers active.
      const active =
        typeof connection.isActive === 'function'
          ? connection.isActive(compilation)
          : true;
      if (active === false) continue;
      const targetResource = resourceOf(target);
      if (!targetResource) continue;
      if (markoOnly) {
        // Edge must stay inside the .marko→.marko closure.
        if (!isMarkoResource(targetResource)) continue;
        if (!isMarkoResource(resourceOf(current))) continue;
      }
      seenModules.add(target);
      if (isMarkoResource(targetResource)) {
        files.add(targetResource.replace(/\?.*$/, ''));
      }
      queue.push(target);
    }
  }

  return files;
}
