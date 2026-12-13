const EXTERNAL_PREFIX_RE = /^(?:[a-zA-Z][a-zA-Z\d+\-.]*:)?\/\//;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+\-.]*:/;
const UNSAFE_URL_CHARS_RE = /[\s"'<>\\\x00-\x1f\x7f]/;

/**
 * Normalize an app base pathname so it always starts and ends with "/".
 *
 * Examples:
 *   undefined / "" / "/"  -> "/"
 *   "docs" / "/docs"      -> "/docs/"
 *   "/docs/v2/"           -> "/docs/v2/"
 *
 * Rejects full URLs, protocol-relative URLs, relative segments ("./", "../"),
 * queries, hashes, and unsafe characters.
 */
export function normalizeBase(raw?: string): string {
  if (raw == null || raw === "") return "/";
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "/") return "/";

  if (EXTERNAL_PREFIX_RE.test(trimmed) || SCHEME_RE.test(trimmed)) {
    throw new Error(
      `[markopack] \`base\` must be a pathname (e.g. "/docs/"), not a URL (${JSON.stringify(raw)}). Use \`assetPrefix\` for a CDN origin.`,
    );
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error(
      `[markopack] \`base\` must not contain a query string or hash (${JSON.stringify(raw)}).`,
    );
  }
  if (UNSAFE_URL_CHARS_RE.test(trimmed)) {
    throw new Error(
      `[markopack] \`base\` contains invalid URL characters (${JSON.stringify(raw)}).`,
    );
  }
  if (/^\.\.?(\/|$)/.test(trimmed)) {
    throw new Error(
      `[markopack] \`base\` must be an absolute pathname starting with "/" (${JSON.stringify(raw)}).`,
    );
  }

  const stripped = trimmed.replace(/^\/+|\/+$/g, "");
  if (!stripped) return "/";

  const segments = stripped.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new Error(
        `[markopack] \`base\` contains an invalid path segment (${JSON.stringify(raw)}).`,
      );
    }
  }

  return `/${segments.join("/")}/`;
}

/**
 * Whether a normalized asset prefix points to an external origin
 * ("https://...", "http://...", or protocol-relative "//cdn.example.com/...").
 */
export function isExternalAssetPrefix(prefix: string): boolean {
  return EXTERNAL_PREFIX_RE.test(prefix);
}

/**
 * Normalize an asset prefix (`assetPrefix` / `output.publicPath`) so it always
 * ends with "/". Defaults to `normalizeBase(base)` when omitted or empty.
 *
 * Accepts:
 *   - same-origin pathnames ("/", "/docs/", "/assets")
 *   - full HTTP(S) URLs ("https://cdn.example.com", "https://cdn.example.com/app/")
 *   - protocol-relative URLs ("//cdn.example.com/app/")
 *
 * Rejects `"auto"` (cannot be resolved on the server during SSR), relative
 * paths ("./", "../"), queries, hashes, and unsafe characters.
 */
export function normalizeAssetPrefix(
  raw: string | undefined,
  base?: string,
): string {
  const normalizedBase = normalizeBase(base);
  if (raw == null || raw === "") return normalizedBase;
  const trimmed = raw.trim();
  if (trimmed === "") return normalizedBase;

  if (trimmed === "auto") {
    throw new Error(
      '[markopack] `assetPrefix` / `output.publicPath` cannot be "auto" — SSR renders asset tags on the server where document.currentScript is unavailable. Use a pathname (e.g. "/subpath/") or a full URL.',
    );
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error(
      `[markopack] \`assetPrefix\` must not contain a query string or hash (${JSON.stringify(raw)}).`,
    );
  }
  if (UNSAFE_URL_CHARS_RE.test(trimmed)) {
    throw new Error(
      `[markopack] \`assetPrefix\` contains invalid URL characters (${JSON.stringify(raw)}).`,
    );
  }

  if (EXTERNAL_PREFIX_RE.test(trimmed)) {
    const parseable = trimmed.startsWith("//") ? `http:${trimmed}` : trimmed;
    let parsed: URL;
    try {
      parsed = new URL(parseable);
    } catch {
      throw new Error(
        `[markopack] \`assetPrefix\` is not a valid URL (${JSON.stringify(raw)}).`,
      );
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `[markopack] \`assetPrefix\` URL must use http: or https: (${JSON.stringify(raw)}).`,
      );
    }
    return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
  }

  if (SCHEME_RE.test(trimmed)) {
    throw new Error(
      `[markopack] \`assetPrefix\` must be a pathname or http(s) URL (${JSON.stringify(raw)}).`,
    );
  }

  return normalizeBase(trimmed);
}

/**
 * Derive a local same-origin pathname prefix for the dev server when
 * `assetPrefix` points at an external CDN origin (e.g.
 * "https://cdn.example.com/assets/" -> "/assets/"). Same-origin prefixes are
 * returned unchanged.
 */
export function localAssetPrefixForDev(normalizedAssetPrefix: string): string {
  if (!isExternalAssetPrefix(normalizedAssetPrefix)) {
    return normalizedAssetPrefix;
  }
  const parseable = normalizedAssetPrefix.startsWith("//")
    ? `http:${normalizedAssetPrefix}`
    : normalizedAssetPrefix;
  return normalizeBase(new URL(parseable).pathname);
}

/**
 * Strip a normalized base pathname from `pathname` on a segment boundary.
 * Returns the app-relative pathname starting with "/", or `null` if `pathname`
 * is outside `normalizedBase`.
 *
 * Examples (normalizedBase = "/docs/"):
 *   "/docs"        -> "/"
 *   "/docs/"       -> "/"
 *   "/docs/about"  -> "/about"
 *   "/docs2"       -> null
 *   "/"            -> null
 */
export function stripBase(
  pathname: string,
  normalizedBase: string,
): string | null {
  if (normalizedBase === "/") return pathname;
  const prefix = normalizedBase.slice(0, -1);
  if (pathname === prefix) return "/";
  if (pathname.startsWith(normalizedBase)) {
    return pathname.slice(prefix.length);
  }
  if (/[^\x20-\x7e]/.test(normalizedBase)) {
    const wireBase = new URL(normalizedBase, "http://localhost").pathname;
    const wirePrefix = wireBase.slice(0, -1);
    if (pathname === wirePrefix) return "/";
    if (pathname.startsWith(wireBase)) {
      return pathname.slice(wirePrefix.length);
    }
  }
  return null;
}

/**
 * Prepend a normalized base pathname to an app-relative pathname.
 *
 * Examples (normalizedBase = "/docs/"):
 *   "/"        -> "/docs/"
 *   "/about"   -> "/docs/about"
 *   "/404"     -> "/docs/404"
 *   "/404/"    -> "/docs/404/"
 */
export function prependBase(pathname: string, normalizedBase: string): string {
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  if (normalizedBase === "/") return normalized;
  return `${normalizedBase.slice(0, -1)}${normalized}`;
}
