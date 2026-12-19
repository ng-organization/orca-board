import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";

interface BoardStaticAsset {
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly cacheControl: string;
}

export type BoardStaticAssetReader = (
  pathname: string,
) => BoardStaticAsset | null;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
};

function decodeSafeRelativePath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch (err: unknown) {
    if (err instanceof URIError) {
      return null;
    }
    throw err;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    return null;
  }
  const stripped = decoded.startsWith("/") ? decoded.slice(1) : decoded;
  if (stripped.length === 0) {
    return "index.html";
  }
  const segments = stripped.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  return stripped;
}

function resolveContainedFile(
  realRoot: string,
  relativePath: string,
): string | null {
  const candidate = resolve(realRoot, relativePath);
  if (!existsSync(candidate)) {
    return null;
  }
  const realCandidate = realpathSync(candidate);
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (realCandidate !== realRoot && !realCandidate.startsWith(rootPrefix)) {
    return null;
  }
  return statSync(realCandidate).isFile() ? realCandidate : null;
}

export function createBoardStaticAssetReader(
  distDir: string,
): BoardStaticAssetReader | null {
  if (!existsSync(distDir)) {
    return null;
  }
  const realRoot = realpathSync(distDir);
  if (!statSync(realRoot).isDirectory()) {
    return null;
  }

  return (pathname: string): BoardStaticAsset | null => {
    const rel = decodeSafeRelativePath(pathname);
    if (rel === null) {
      return null;
    }
    const exact = resolveContainedFile(realRoot, rel);
    const hasExtension = extname(rel).length > 0;
    const resolvedFile =
      exact ?? (!hasExtension ? resolveContainedFile(realRoot, "index.html") : null);
    if (resolvedFile === null) {
      return null;
    }
    const ext = extname(resolvedFile).toLowerCase();
    const contentType = MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
    const cacheControl =
      ext === ".html" || rel === "service-worker.js"
        ? "no-store"
        : rel.startsWith("assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache";
    return {
      body: new Uint8Array(readFileSync(resolvedFile)),
      contentType,
      cacheControl,
    };
  };
}
