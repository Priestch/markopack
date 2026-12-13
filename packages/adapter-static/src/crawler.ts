import { normalizeBase, stripBase } from "@markopack/core/utils/base";
import fs from "fs";
import { WritableStream as Parser } from "htmlparser2/WritableStream";
import kleur from "kleur";
import nodePath from "path";
import { finished } from "stream/promises";

const ignoredRels = new Set(["nofollow", "enclosure", "external"]);

/**
 * Known static-asset extensions. A discovered link ending in one is a file
 * reference — e.g. an md image pipeline wrapping its originals in
 * `<a href="/_markopress/image/…/pic.png">` — not a page: assets reach the
 * output through the public-copy step, so visiting them only produces 404
 * noise (and, worse, `pic.png.html` 404 documents). Deliberately an
 * extension allowlist rather than a generic `/\.\w+$/`: dotted page routes
 * (`/docs/v1.2`) must keep being crawled. Seed paths (the route table)
 * bypass `scheduleVisit`, so real routes are unaffected either way.
 */
const assetExtRe = /\.(?:svg|png|jpe?g|gif|webp|avif|ico|css|mjs|cjs|js|map|woff2?|ttf|otf|eot|mp4|webm|mov|mp3|wav|ogg|pdf|zip|gz|txt|xml|json)$/i;

export interface Options {
  out?: string;
  origin?: string;
  notFoundPath?: string;
  /** Public base pathname (e.g. "/docs/"). Default: "/". */
  base?: string;
}

/** The outcome of crawling a single path. */
export interface VisitResult {
  /** The path that was crawled. */
  path: string;
  /** The status the path answered with. */
  status: number;
  /**
   * Whether the path was crawled without error. `false` means a page was
   * expected here and failed to render, so nothing was written for it. A
   * successful visit may still write no file — a redirect the crawler cannot
   * resolve, or a success status with no page to prerender.
   */
  ok: boolean;
  /** Absolute path of the file written, when the visit produced one. */
  file?: string;
}

/** The visits of a crawl, bucketed by outcome. */
export interface CrawlResults {
  /** Paths crawled without error, including those with nothing to prerender. */
  success: VisitResult[];
  /** Paths that answered with a redirect. */
  redirect: VisitResult[];
  /** Paths that answered `404`, other than the crawled 404 page itself. */
  notFound: VisitResult[];
  /** Paths a page was expected at that failed to render. */
  failure: VisitResult[];
  /**
   * Paths listed under the logged summary — every path in `notFound`, plus
   * every path whose status `visit` has no handling for. Overlaps the other
   * buckets.
   */
  records: VisitResult[];
}

export interface Crawler {
  crawl(paths: string[]): Promise<CrawlResults>;
}

export default function createCrawler(
  makeRequest: (request: Request) => Promise<Response>,
  opts: Options = {},
): Crawler {
  const origin = new URL(opts.origin || `http://localhost`);
  const out = nodePath.resolve(opts.out || "dist");
  const base = normalizeBase(opts.base);
  const wireBase = new URL(base, origin).pathname;
  const wirePrefix = wireBase === "/" ? "" : wireBase.slice(0, -1);

  // Under a non-root base (e.g. "/docs/"), both "/docs" and "/docs/" denote
  // the app root (`out/index.html`). Normalize "/docs" to "/docs/" before
  // deduplicating and visiting so a link like `<a href="/docs">` cannot race
  // with the seeded "/docs/" on `index.html` or overwrite it with a 302 stub
  // under `trailingSlashes: "RedirectWith"`.
  function canonicalizePath(path: string): string {
    if (!wirePrefix) return path;
    const queryIdx = path.indexOf("?");
    const pathname = queryIdx === -1 ? path : path.slice(0, queryIdx);
    if (pathname === wirePrefix) {
      return wireBase + (queryIdx === -1 ? "" : path.slice(queryIdx));
    }
    return path;
  }

  const notFoundPath =
    opts.notFoundPath &&
    canonicalizePath(resolvePath(opts.notFoundPath, origin)!);
  let seen: Set<string>;
  let pending: Promise<void> | undefined;
  // Local fix — diverged from upstream @marko/run-adapter-static (see
  // UPSTREAM_SYNC.md). Upstream fires every queued path at once —
  // `startPaths.map(visit)` plus every link discovered mid-flight — with no
  // concurrency cap, so peak memory scales with concurrent visits ×
  // per-render cost: quadratic on nav-heavy sites (every page linking every
  // page), OOM-ing past a few thousand routes. The start queue is also not
  // deduplicated (`seen` only guards link discovery), so overlapping entries
  // each spawn their own visit. Here the promise-wave queue becomes a path
  // queue drained by MAX_CONCURRENT_VISITS workers.
  const MAX_CONCURRENT_VISITS = 100;
  let nextPaths: string[] = [];
  let active = 0;
  let firstError: unknown;
  let idle: (() => void) | undefined;
  let collected: VisitResult[] = [];

  function isExistingHtmlFile(path: string) {
    // Public files have already been copied to `out`, but makeRequest may call
    // only the router (not the static-file middleware). Don't mistake a link
    // to one of those documents for a route. Check the exact file, not just
    // the extension: /generated.html can still be a real application route.
    let rawPathname: string;
    try {
      rawPathname = decodeURIComponent(new URL(path, origin).pathname);
    } catch {
      return false;
    }
    const pathname = stripBase(rawPathname, base);
    if (pathname === null || !/\.html?$/i.test(pathname)) return false;

    const file = nodePath.resolve(out, "." + pathname);
    const relative = nodePath.relative(out, file);
    if (
      relative === ".." ||
      relative.startsWith(".." + nodePath.sep) ||
      nodePath.isAbsolute(relative)
    ) {
      return false;
    }
    try {
      return fs.statSync(file).isFile();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  }

  function scheduleVisit(path: string) {
    const canonical = canonicalizePath(path);
    const pathname = new URL(canonical, origin).pathname;
    if (stripBase(pathname, wireBase) === null) return;
    if (assetExtRe.test(pathname)) return;
    if (!seen.has(canonical)) {
      seen.add(canonical);
      // Explicit seed routes bypass this check and retain precedence over
      // copied public files, matching the adapter's build-output policy.
      if (!isExistingHtmlFile(canonical)) nextPaths.push(canonical);
    }
  }

  function pump() {
    while (
      firstError === undefined &&
      active < MAX_CONCURRENT_VISITS &&
      nextPaths.length > 0
    ) {
      const path = nextPaths.shift()!;
      active++;
      visit(path)
        .then(
          (result) => {
            collected.push(result);
          },
          (err: unknown) => {
            firstError ??= err;
          },
        )
        .then(() => {
          active--;
          pump();
          if (idle) {
            const wake = idle;
            idle = undefined;
            wake();
          }
        });
    }
  }

  async function visit(path: string): Promise<VisitResult> {
    const url = new URL(path, origin);
    const strippedPathname = stripBase(url.pathname, wireBase);
    if (strippedPathname === null) {
      return { path, status: 404, ok: true };
    }
    const parser = new Parser({
      onopentag(name, attrs) {
        const href = getTagHref(name, attrs);
        // Relative to the page it was found on, not the origin: `./sibling` on
        // /docs/reference/language is /docs/reference/sibling, not /sibling.
        const found = href && resolvePath(href, url);

        if (found !== undefined) {
          scheduleVisit(found);
        }
      },
    });

    const abortController = new AbortController();
    let pageWriter: fs.WriteStream | undefined;
    try {
      const req = new Request(url, {
        method: "GET",
        signal: abortController.signal as any,
        headers: { accept: "text/html" },
      });

      const res = await makeRequest(req);
      const status = res.status;
      const htmlContentType = !!res.headers
        .get("content-type")
        ?.includes("text/html");

      let redirect: string | undefined;

      // The request goes out as written; the page is filed where a static host
      // will look for it (see toOutputPath). When `base` is set, the base
      // prefix is stripped so `out` directly represents the mounted directory.
      const outPath = toOutputPath(strippedPathname) + url.search;
      let filePath = nodePath.join(
        out,
        outPath.endsWith("/") ? outPath + "index.html" : outPath + ".html",
      );
      switch (res.status) {
        case 200:
          if (!htmlContentType) {
            if (/\.\w+$/.test(strippedPathname)) {
              filePath = nodePath.join(out, outPath);
            } else {
              abortController.abort();
              return { path, status, ok: true };
            }
          }
          break;
        case 404:
          // Only the configured 404 route is an output document. A broken
          // link stays in the diagnostics, never becoming a static page
          // containing the router's 404 body (e.g. policy.html.html).
          if (
            !notFoundPath ||
            !htmlContentType ||
            withoutTrailingSlash(path) !== withoutTrailingSlash(notFoundPath)
          ) {
            abortController.abort();
            return { path, status, ok: true };
          }
          break;
        case 301:
        case 302:
        case 307:
        case 308: {
          const location = res.headers.get("location")?.trim();
          if (!location) {
            abortController.abort();
            return { path, status, ok: true };
          }

          redirect = resolvePathWithHash(location, url);

          if (redirect) {
            const redirectPath = resolvePath(location, url);
            if (redirectPath) {
              scheduleVisit(redirectPath);
            }
          } else {
            redirect = location;
          }
          break;
        }
        default: {
          abortController.abort();
          // Only an error status means a page was expected here and failed; a
          // non-200 success (a handler-only route's 204) has nothing to prerender.
          return { path, status, ok: status < 400 };
        }
      }

      fs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
      pageWriter = fs.createWriteStream(filePath);

      if (redirect) {
        if (path !== notFoundPath) {
          const html = `<!DOCTYPE html><meta http-equiv=Refresh content="0;url=${redirect.replace(/"/g, "&#40;")}">`;
          pageWriter.write(html);
        }
      } else if (res.body) {
        await res.body.pipeTo(
          new WritableStream({
            write(data) {
              pageWriter!.write(data);
              parser.write(data);
            },
          }),
        );
      }

      return { path, status, ok: true, file: filePath };
    } finally {
      parser.end();
      if (pageWriter) {
        pageWriter.end();
        await finished(pageWriter);
      }
    }
  }

  return {
    async crawl(paths: string[] = [wireBase]) {
      if (pending) {
        await pending;
      }

      const startPaths = [
        ...new Set(
          paths
            .map((path) => {
              const resolved = resolvePath(path, origin);
              return resolved ? canonicalizePath(resolved) : undefined;
            })
            .concat(notFoundPath)
            .filter(Boolean) as string[],
        ),
      ];

      seen = new Set(startPaths);
      nextPaths = [...startPaths];
      active = 0;
      firstError = undefined;
      collected = [];

      const results: CrawlResults = {
        success: [],
        redirect: [],
        notFound: [],
        failure: [],
        records: [],
      };
      try {
        pending = (async () => {
          pump();
          while (
            firstError !== undefined
              ? active > 0
              : active > 0 || nextPaths.length > 0
          ) {
            await new Promise<void>((resolve) => {
              idle = resolve;
            });
          }
          if (firstError !== undefined) {
            throw firstError;
          }
        })();
        await pending;
      } finally {
        pending = undefined;
      }

      // Bucketed one at a time after the drain, in visit-completion order.
      for (const result of collected) {
        const { ok, status, path } = result;
        // The 404 page is seeded by the crawl and answers 404 by design, so
        // it prerendered like any other page rather than pointing nowhere.
        const seeded404 =
          status === 404 &&
          !!notFoundPath &&
          withoutTrailingSlash(path) === withoutTrailingSlash(notFoundPath);

        if (!ok) {
          results.failure.push(result);
        } else if (status >= 300 && status < 400) {
          results.redirect.push(result);
        } else if (status === 404 && !seeded404) {
          results.notFound.push(result);
        } else {
          results.success.push(result);
        }

        switch (status) {
          case 200:
          case 301:
          case 302:
          case 307:
          case 308:
            break;
          default:
            // Worth eyes even when nothing failed: a 404 is nearly always a
            // link to a page that is gone, and other statuses wrote no file.
            if (!seeded404) {
              results.records.push(result);
            }
        }
      }

      const { success, redirect, notFound, failure, records } = results;
      const visited =
        success.length + redirect.length + notFound.length + failure.length;

      console.log(
        `Crawled ${kleur.cyan(visited)}, success ${kleur.green(success.length)}, ` +
          `failed ${kleur.red(failure.length)}, redirect ${kleur.magenta(redirect.length)}, ` +
          `not found ${kleur.yellow(notFound.length)}` +
          (records.length
            ? "\n" +
              records
                .map(({ path, status }) => `${kleur.gray(path)} ${status}`)
                .join("\n")
            : ""),
      );

      // A failed path writes no file, so green here would ship the site missing
      // that page. Reported together so one broken route cannot hide the rest.
      if (failure.length) {
        throw new Error(
          `Static build failed: ${failure.length} ${
            failure.length === 1 ? "route" : "routes"
          } did not render and ${
            failure.length === 1 ? "was" : "were"
          } left out of the build output.\n` +
            failure.map(({ status, path }) => `  ${status} ${path}`).join("\n"),
        );
      }

      return results;
    },
  };
}

function getTagHref(tagName: string, attrs: Record<string, string>) {
  switch (tagName) {
    case "a":
      // `download` on its own parses to an empty string, so presence is what
      // decides here: a truthiness check only ever skipped `download="name"`.
      if (attrs.href && attrs.download == null && !hasIgnoredRel(attrs.rel)) {
        return attrs.href;
      }
      break;
    case "link":
      if (attrs.href) {
        // `rel` is a token list, so each token is matched on its own: a switch
        // on the whole attribute misses `rel="alternate stylesheet"`.
        for (const rel of relTokens(attrs.rel)) {
          switch (rel) {
            case "alternate":
            case "author":
            case "canonical":
            case "help":
            case "license":
            case "next":
            case "prefetch":
            case "prerender":
            case "prev":
            case "search":
            case "tag":
              return attrs.href;
            case "preload":
              if (attrs.as === "document") {
                return attrs.href;
              }
              break;
          }
        }
      }
      break;
    case "iframe":
      return attrs.src;
  }
}

function hasIgnoredRel(rel: string | undefined) {
  for (const value of relTokens(rel)) {
    if (ignoredRels.has(value)) {
      return true;
    }
  }

  return false;
}

function relTokens(rel: string | undefined) {
  return rel ? rel.split(/\s+/) : [];
}

/**
 * `base` is the page a link was found on, so that a relative href resolves the
 * way a browser would. Links off-origin are skipped.
 */
function resolveUrl(href: string, base: URL) {
  try {
    const url = new URL(href, base);
    if (url.origin === base.origin) {
      return url;
    }
  } catch {
    return undefined;
  }
}

function resolvePath(href: string, base: URL) {
  const url = resolveUrl(href, base);
  return url && url.pathname + url.search;
}

function resolvePathWithHash(href: string, base: URL) {
  const url = resolveUrl(href, base);
  return url && url.pathname + url.search + url.hash;
}

/**
 * `/404/` and `/404` reach the same route, so the slash comes off before two
 * paths are compared. The root keeps its slash — trimmed to `""` it would stop
 * looking like a path at all.
 */
function withoutTrailingSlash(path: string) {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

/**
 * Where a crawled path is filed. A static host decodes the request path before
 * it looks a file up, so the page reached at `/%E4%B8%AD%E6%96%87` has to be
 * written as `中文.html`: under the escaped name it is only found through a
 * URL that escapes the `%` once more, which no browser sends for that route.
 *
 * Segments are decoded one at a time, and only where the decoded text makes a
 * safe file name. Decoding the whole path would turn an encoded separator into
 * a real one: `/blog/..%2F..%2Fescape` is an ordinary page on a site with a
 * dynamic or catch-all route, and would be written outside the output.
 */
function toOutputPath(pathname: string) {
  return pathname
    .split("/")
    .map((segment) => {
      if (!segment.includes("%")) return segment;
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        return segment; // A malformed escape stays as it came.
      }
      return isSafeFileName(decoded) ? decoded : segment;
    })
    .join("/");
}

function isSafeFileName(segment: string) {
  return (
    segment !== "." &&
    segment !== ".." &&
    // Path separators, control characters, and what Windows forbids in a name.
    !/[\\/\p{Cc}<>:"|?*]/u.test(segment)
  );
}
