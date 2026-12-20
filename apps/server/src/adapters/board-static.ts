import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import {
  createStaticCompressionCache,
  getStaticCompressionMode,
  negotiateStaticContentEncoding,
  type StaticCompressionCache,
  type StaticCompressionMode,
  type StaticContentEncoding,
  type StaticFileIdentity,
} from "./board-static-compression.ts";

interface BoardStaticAsset {
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly cacheControl: string;
  readonly contentEncoding?: StaticContentEncoding;
  readonly varyAcceptEncoding?: boolean;
}

export type BoardStaticAssetReader = (
  pathname: string,
  acceptEncoding?: string,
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
): StaticFileIdentity | null {
  const candidate = resolve(realRoot, relativePath);
  if (!existsSync(candidate)) {
    return null;
  }
  let realCandidate: string;
  let stats: ReturnType<typeof statSync>;
  try {
    realCandidate = realpathSync(candidate);
    const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
    if (realCandidate !== realRoot && !realCandidate.startsWith(rootPrefix)) {
      return null;
    }
    stats = statSync(realCandidate);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
  if (!stats.isFile()) {
    return null;
  }
  return {
    realPath: realCandidate,
    mtimeMs: stats.mtimeMs,
    size: stats.size,
  };
}

function buildStaticAssetPayload(params: {
  readonly file: StaticFileIdentity;
  readonly contentType: string;
  readonly cacheControl: string;
  readonly compressionMode: StaticCompressionMode | null;
  readonly acceptEncoding: string | undefined;
  readonly cache: StaticCompressionCache;
}): BoardStaticAsset {
  const readRaw = (): Uint8Array =>
    new Uint8Array(readFileSync(params.file.realPath));
  if (params.compressionMode === null) {
    return {
      body: readRaw(),
      contentType: params.contentType,
      cacheControl: params.cacheControl,
    };
  }
  const encoding = negotiateStaticContentEncoding(params.acceptEncoding);
  if (encoding === null) {
    return {
      body: readRaw(),
      contentType: params.contentType,
      cacheControl: params.cacheControl,
      varyAcceptEncoding: true,
    };
  }
  return {
    body: params.cache.readCompressed(
      params.file,
      encoding,
      params.compressionMode,
      readRaw,
    ),
    contentType: params.contentType,
    cacheControl: params.cacheControl,
    contentEncoding: encoding,
    varyAcceptEncoding: true,
  };
}

export function createBoardStaticAssetReader(
  distDir: string,
  options?: { readonly maxCacheEntries?: number },
): BoardStaticAssetReader | null {
  if (!existsSync(distDir)) {
    return null;
  }
  const realRoot = realpathSync(distDir);
  if (!statSync(realRoot).isDirectory()) {
    return null;
  }
  const cache = createStaticCompressionCache(options?.maxCacheEntries);

  return (
    pathname: string,
    acceptEncoding?: string,
  ): BoardStaticAsset | null => {
    const rel = decodeSafeRelativePath(pathname);
    if (rel === null) {
      return null;
    }
    const exact = resolveContainedFile(realRoot, rel);
    const hasExtension = extname(rel).length > 0;
    const resolvedFile =
      exact ??
      (!hasExtension ? resolveContainedFile(realRoot, "index.html") : null);
    if (resolvedFile === null) {
      return null;
    }
    const ext = extname(resolvedFile.realPath).toLowerCase();
    const contentType = MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
    const cacheControl =
      ext === ".html" || rel === "service-worker.js"
        ? "no-store"
        : rel.startsWith("assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache";
    return buildStaticAssetPayload({
      file: resolvedFile,
      contentType,
      cacheControl,
      compressionMode: getStaticCompressionMode(ext),
      acceptEncoding,
      cache,
    });
  };
}
