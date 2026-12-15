import { API_PREFIX } from "@orca-board/contract";

export const SHELL_CACHE_PREFIX = "orca-board-shell:";

const SHELL_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  ".webmanifest",
  ".js",
  ".mjs",
  ".css",
  ".woff2",
  ".woff",
  ".ttf",
  ".otf",
  ".png",
  ".svg",
  ".ico",
]);

const HTML_LINK_RELS: ReadonlySet<string> = new Set([
  "stylesheet",
  "modulepreload",
  "manifest",
  "icon",
  "apple-touch-icon",
]);

export type ShellRequestKind =
  | "navigation"
  | "immutable_asset"
  | "revalidate_asset"
  | "bypass";

export interface DiscoveredHtmlShell {
  readonly assetUrls: readonly string[];
  readonly manifestUrls: readonly string[];
  readonly stylesheetUrls: readonly string[];
}

export function buildShellCacheName(
  version: string,
  scriptPathname: string,
): string {
  return `${SHELL_CACHE_PREFIX}${version}:${scriptPathname}`;
}

function getPathnameExtension(pathname: string): string {
  const lastSlash = pathname.lastIndexOf("/");
  const fileName = lastSlash === -1 ? pathname : pathname.slice(lastSlash + 1);
  const dotIdx = fileName.lastIndexOf(".");
  return dotIdx <= 0 ? "" : fileName.slice(dotIdx).toLowerCase();
}

function isExcludedBackendPath(pathname: string): boolean {
  if (pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`)) {
    return true;
  }
  return pathname === "/health" || pathname.startsWith("/health/");
}

export function classifyShellRequest(
  url: URL,
  origin: string,
  method: string,
  mode: string,
): ShellRequestKind {
  if (method.toUpperCase() !== "GET" || url.origin !== origin) {
    return "bypass";
  }
  if (isExcludedBackendPath(url.pathname)) {
    return "bypass";
  }
  if (
    mode === "navigate" ||
    url.pathname === "/" ||
    url.pathname === "/index.html"
  ) {
    return "navigation";
  }
  const ext = getPathnameExtension(url.pathname);
  if (!SHELL_ASSET_EXTENSIONS.has(ext)) {
    return "bypass";
  }
  return url.pathname.startsWith("/assets/")
    ? "immutable_asset"
    : "revalidate_asset";
}

function resolveSameOriginShellAsset(
  rawHref: string,
  baseUrl: string,
  origin: string,
): URL | null {
  const trimmed = rawHref.trim();
  if (trimmed.length === 0 || trimmed.startsWith("data:")) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed, baseUrl);
  } catch (err: unknown) {
    if (err instanceof TypeError) {
      return null;
    }
    throw err;
  }
  parsed.hash = "";
  const kind = classifyShellRequest(parsed, origin, "GET", "same-origin");
  return kind === "immutable_asset" || kind === "revalidate_asset"
    ? parsed
    : null;
}

function parseTagAttributes(rawAttrs: string): ReadonlyMap<string, string> {
  const attrs = new Map<string, string>();
  const attrPattern = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gu;
  for (const match of rawAttrs.matchAll(attrPattern)) {
    const key = (match[1] ?? "").toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    if (key.length > 0) {
      attrs.set(key, val);
    }
  }
  return attrs;
}

function collectHtmlScriptUrls(
  html: string,
  baseUrl: string,
  origin: string,
  assetUrls: Set<string>,
): void {
  for (const match of html.matchAll(/<script\b([^>]*)>/giu)) {
    const src = parseTagAttributes(match[1] ?? "").get("src");
    const resolved =
      src !== undefined ? resolveSameOriginShellAsset(src, baseUrl, origin) : null;
    if (resolved !== null) {
      assetUrls.add(resolved.toString());
    }
  }
}

function recordHtmlLinkTag(
  rawAttrs: string,
  baseUrl: string,
  origin: string,
  assetUrls: Set<string>,
  manifestUrls: Set<string>,
  stylesheetUrls: Set<string>,
): void {
  const attrs = parseTagAttributes(rawAttrs);
  const relTokens = (attrs.get("rel") ?? "")
    .toLowerCase()
    .split(/\s+/u)
    .filter((tok) => tok.length > 0);
  if (!relTokens.some((tok) => HTML_LINK_RELS.has(tok))) {
    return;
  }
  const href = attrs.get("href");
  const resolved =
    href !== undefined ? resolveSameOriginShellAsset(href, baseUrl, origin) : null;
  if (resolved === null) {
    return;
  }
  const full = resolved.toString();
  assetUrls.add(full);
  if (relTokens.includes("manifest")) {
    manifestUrls.add(full);
  }
  if (relTokens.includes("stylesheet") || resolved.pathname.endsWith(".css")) {
    stylesheetUrls.add(full);
  }
}

export function discoverHtmlShellAssets(
  html: string,
  baseUrl: string,
  origin: string,
): DiscoveredHtmlShell {
  const assetUrls = new Set<string>();
  const manifestUrls = new Set<string>();
  const stylesheetUrls = new Set<string>();

  collectHtmlScriptUrls(html, baseUrl, origin, assetUrls);
  for (const match of html.matchAll(/<link\b([^>]*)>/giu)) {
    recordHtmlLinkTag(
      match[1] ?? "",
      baseUrl,
      origin,
      assetUrls,
      manifestUrls,
      stylesheetUrls,
    );
  }

  return {
    assetUrls: [...assetUrls],
    manifestUrls: [...manifestUrls],
    stylesheetUrls: [...stylesheetUrls],
  };
}

export function extractManifestIconUrls(
  manifestText: string,
  manifestUrl: string,
  origin: string,
): readonly string[] {
  const urls = new Set<string>();
  for (const match of manifestText.matchAll(/"src"\s*:\s*"([^"]+)"/gu)) {
    const rawSrc = match[1];
    const resolved =
      rawSrc !== undefined
        ? resolveSameOriginShellAsset(rawSrc, manifestUrl, origin)
        : null;
    if (resolved !== null) {
      urls.add(resolved.toString());
    }
  }
  return [...urls];
}

export function extractCssAssetUrls(
  cssText: string,
  cssUrl: string,
  origin: string,
): readonly string[] {
  const urls = new Set<string>();
  const urlPattern = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/giu;
  for (const match of cssText.matchAll(urlPattern)) {
    const rawRef = match[1] ?? match[2] ?? match[3];
    const resolved =
      rawRef !== undefined
        ? resolveSameOriginShellAsset(rawRef, cssUrl, origin)
        : null;
    if (resolved !== null) {
      urls.add(resolved.toString());
    }
  }
  return [...urls];
}
