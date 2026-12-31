import type { Fetch } from "@marko/run";
import type {
  Adapter,
  AdapterConfig,
  Options as MarkoRunOptions,
  Route,
} from "@markopack/core/types";
import {
  normalizeBase,
  prependBase,
  stripBase,
} from "@markopack/core/utils/base";
import {
  getAvailablePort,
  loadEnv,
  spawnServer,
} from "@markopack/core/utils/server";
import compression from "compression";
import { existsSync, statSync } from "node:fs";
import fs from "fs/promises";
import { createServer, type ServerResponse } from "http";
import type { AddressInfo } from "net";
import path from "path";
import sirv from "sirv";
import { Pool } from "undici";
import { fileURLToPath, pathToFileURL } from "url";
import zlib from "zlib";

import createCrawler from "./crawler.js";

const __dirname = fileURLToPath(path.dirname(import.meta.url));
const defaultEntry = path.join(__dirname, "default-entry");

export interface Options {
  /**
   * Marko Run will automatically discover routes based on your file system and look for any relative anchor links to crawl for more static pages. This option provides additional entry points for site crawling other than those which are statically known.
   *
   * Can be either:
   * - An array of URL strings to generate
   * - A function that receives available routes and returns URL strings (or a Promise resolving to URL strings)
   *
   * ```typescript
   * // Static array of URLs
   * { urls: ['/home', '/about', '/contact'] }
   *
   * // Dynamic function based on routes
   * { urls: (routes) => routes.map(({ path }) => path.path + ".md") }
   *
   * // Async function for dynamic URL generation
   * {
   *   async urls(routes) {
   *     const data = await fetchData();
   *     return data.map(item => `/posts/${item.id}`);
   *   }
   * }
   * ```
   */
  urls?: string[] | ((routes: Route[]) => string[] | Promise<string[]>);
  /**
   * Public base pathname (e.g. `"/docs/"`). Defaults to the `base` passed to
   * `@markopack/rspack`'s `build({ base })` when omitted here. Also used by
   * `startPreview` to serve the static output under that subpath.
   */
  base?: string;
}

export default function staticAdapter(options: Options = {}): Adapter {
  let adapterConfig!: AdapterConfig;
  let markoRunOptions: MarkoRunOptions;
  return {
    name: "static-adapter",

    configure(config) {
      adapterConfig = config;
    },

    pluginOptions(options) {
      return (markoRunOptions = options);
    },

    getEntryFile() {
      return defaultEntry;
    },

    startPreview({ options: previewOptions }) {
      const { dir, port, envFile } = previewOptions;
      const base = normalizeBase(options.base ?? adapterConfig?.base);
      const notFoundUrl = prependBase("/404", base);
      envFile && loadEnv(envFile);

      const compress = compression({
        flush: zlib.constants.Z_PARTIAL_FLUSH,
        threshold: 500,
      });
      const staticServe = sirv(path.join(dir, "public"), {
        extensions: ["html"],
        setHeaders(res, pathname) {
          if (pathname === "/404") {
            forceStatus(res, 404);
          }
        },
      });
      const server = createServer((req, res) =>
        compress(req as any, res as any, () => {
          if (base !== "/") {
            const parsed = new URL(req.url || "/", "http://localhost");
            const stripped = stripBase(parsed.pathname, base);
            if (stripped === null) {
              res.writeHead(404, {
                "content-type": "text/plain; charset=utf-8",
              });
              res.end(`Preview server is mounted at ${base}\n`);
              return;
            }
            req.url = stripped + parsed.search;
          }
          staticServe(req, res, () => {
            const currentPath = req.url
              ? new URL(req.url, "http://localhost").pathname
              : "/";
            if (currentPath === "/404") {
              res.writeHead(404);
            } else {
              res.writeHead(302, { location: notFoundUrl });
            }
            res.end();
          });
        }),
      );

      return new Promise((resolve) => {
        const listener = server.listen(port, () => {
          const address = listener.address() as AddressInfo;
          console.log(
            `Preview server started: http://localhost:${address.port}${base}`,
          );
          resolve({
            port: address.port,
            close() {
              listener.close();
            },
          });
        });
      });
    },

    async buildEnd({ config, routes, builtEntries, sourceEntries }) {
      const { envFile } = adapterConfig;
      const base = normalizeBase(
        options.base ??
          (config as { base?: string } | undefined)?.base ??
          adapterConfig?.base ??
          markoRunOptions?.base,
      );

      const pathsToVisit: string[] = [];
      for (const route of routes.list) {
        if (!route.path.params || !Object.keys(route.path.params).length) {
          pathsToVisit.push(prependBase(route.path.path, base));
        }
      }
      const extraUrls =
        typeof options.urls === "function"
          ? await options.urls(routes.list)
          : options.urls;
      if (extraUrls) {
        for (const url of extraUrls) {
          pathsToVisit.push(prependBase(url, base));
        }
      }

      const defaultEntry = await this.getEntryFile!();

      const trailingSlash =
        markoRunOptions.trailingSlashes === "RedirectWith" ||
        markoRunOptions.trailingSlashes === "RewriteWith";
      const notFoundPath = routes.special["404"]
        ? prependBase("/404" + (trailingSlash ? "/" : ""), base)
        : undefined;

      if (sourceEntries[0] === defaultEntry) {
        envFile && (await loadEnv(envFile));
        const outDir = path.join(path.dirname(builtEntries[0]), "public");

        // A previous build may have left stale pages/assets here — crawled
        // pages own this directory, so start from clean. Without this,
        // deleted routes and old hashed assets survive rebuilds (and mask
        // regressions when tests reuse the output dir).
        await fs.rm(outDir, { recursive: true, force: true });

        // 项目 public/ 约定（Vite publicDir 对齐）：源站静态资产先拷入静态根。
        // 爬取页面与 client 资产后写入、同名覆盖——构建产物优先（Vite 同语义）。
        const publicDir = path.join(adapterConfig.root, "public");
        if (existsSync(publicDir)) {
          await fs.cp(publicDir, outDir, { recursive: true });
        }

        // Browser assets are emitted to the sibling `client` directory while
        // crawled pages land in `public` — merge the two so referenced
        // /static/... assets resolve. The fallback index.html from the client
        // build is skipped: crawled pages own the HTML.
        const clientDir = path.join(path.dirname(builtEntries[0]), "..", "client");
        await fs
          .cp(clientDir, outDir, {
            recursive: true,
            filter: (src) => path.basename(src) !== "index.html",
          })
          .catch((err) => {
            // A failed copy used to be swallowed whole: crawled pages then
            // referenced /static/... assets that 404ed with no build-time
            // hint. (A missing client dir is fine — routes-only builds
            // have no browser assets to merge.)
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
              console.warn(
                `[markopack:adapter-static] copying browser assets from ${clientDir} failed:`,
                err instanceof Error ? err.message : err,
              );
            }
          });

        // A previous build/dev call in the same process may have populated
        // globalThis.__MARKO_MANIFEST__; clear it so the newly built server
        // bundle reads its own injected manifest instead of a stale one.
        delete (globalThis as any).__MARKO_MANIFEST__;
        const mod = await import(pathToFileURL(builtEntries[0]).href);
        const fetch: Fetch = mod.fetch || mod.default?.fetch;
        const crawler = createCrawler(
          async (request) => {
            const response = await fetch(request, {});
            return response || new Response(null, { status: 404 });
          },
          {
            out: outDir,
            base,
            notFoundPath,
          },
        );
        await crawler.crawl(pathsToVisit);

        // Rendering during the crawl can write assets into the project's
        // public/ directory (SSR-time image pipelines and the like). Those
        // writes happen after the copy above, so on a cold build they landed
        // only in the source directory: pages shipped referencing files the
        // output did not contain, and only the next build — with the files
        // already on disk — produced a complete deploy. A second, no-clobber
        // pass picks them up: crawled pages and client assets are already in
        // `out` and so are skipped, leaving the copy order's precedence
        // untouched. A file overwritten in place during the crawl keeps its
        // pre-crawl copy (stale-but-present, same as before this pass).
        if (existsSync(publicDir)) {
          await fs.cp(publicDir, outDir, {
            recursive: true,
            filter: (src, dest) =>
              statSync(src).isDirectory() || !existsSync(dest),
          });
        }
      } else {
        const port = await getAvailablePort();
        const origin = `http://localhost:${port}`;
        const client = new Pool(origin);

        const server = await spawnServer(
          `node ${builtEntries[0]}`,
          [],
          port,
          envFile,
        );
        const crawler = createCrawler(
          async (request) => {
            const url = new URL(request.url, origin);
            const headers: Record<string, string> = {};
            request.headers.forEach((value, key) => {
              headers[key] = value;
            });
            const responseData = await client.request({
              path: url.pathname + url.search,
              method: request.method as any,
              signal: request.signal,
              headers,
            });
            return new Response(responseData.body as any, {
              status: responseData.statusCode,
              headers: responseData.headers as Record<string, string>,
            });
          },
          {
            origin,
            base,
            notFoundPath,
          },
        );

        try {
          await crawler.crawl(pathsToVisit);
        } finally {
          await client.close();
          server.close();
        }
      }

      for (const file of builtEntries) {
        await fs.rm(file, { maxRetries: 5 }).catch((err) => {
          // Cleanup only — the crawl already succeeded — but say so
          // instead of leaving a mystery server bundle behind in dist.
          console.warn(
            `[markopack:adapter-static] could not remove built server entry ${file}:`,
            err instanceof Error ? err.message : err,
          );
        });
      }
    },
  };
}

/**
 * Pin a response's status code across sirv's `send`, which ends with an
 * unconditional `res.writeHead(200, headers)` and so discards anything assigned
 * to `res.statusCode` from the `setHeaders` hook it calls first.
 */
function forceStatus(res: ServerResponse, status: number) {
  const { writeHead } = res;
  res.writeHead = function (this: ServerResponse, ...args: unknown[]) {
    res.writeHead = writeHead;
    args[0] = status;
    return (writeHead as (...args: unknown[]) => ServerResponse).apply(
      this,
      args,
    );
  } as ServerResponse["writeHead"];
}
