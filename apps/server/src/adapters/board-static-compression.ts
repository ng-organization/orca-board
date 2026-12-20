import {
  brotliCompressSync,
  constants as zlibConstants,
  gzipSync,
} from "node:zlib";

export type StaticContentEncoding = "br" | "gzip";
export type StaticCompressionMode = "text" | "generic";

export interface StaticFileIdentity {
  readonly realPath: string;
  readonly mtimeMs: number;
  readonly size: number;
}

export interface StaticCompressionCache {
  readCompressed(
    file: StaticFileIdentity,
    encoding: StaticContentEncoding,
    mode: StaticCompressionMode,
    readRaw: () => Uint8Array,
  ): Uint8Array;
}

interface CachedEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly body: Uint8Array;
}

interface ParsedAcceptEncodingItem {
  readonly coding: string;
  readonly weight: number;
}

const DEFAULT_MAX_CACHE_ENTRIES = 256;
const BROTLI_QUALITY = 6;
const GZIP_LEVEL = 6;

const TOKEN_OR_WILDCARD_PATTERN = /^(?:\*|[!#$%&'*+\-.^_`|~0-9a-z]+)$/u;
const QVALUE_PATTERN = /^(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/u;

const COMPRESSION_MODE_BY_EXTENSION: Readonly<
  Record<string, StaticCompressionMode>
> = {
  ".html": "text",
  ".webmanifest": "text",
  ".js": "text",
  ".mjs": "text",
  ".css": "text",
  ".json": "text",
  ".svg": "text",
  ".txt": "text",
  ".woff2": "generic",
  ".woff": "generic",
  ".ttf": "generic",
  ".otf": "generic",
};

export function getStaticCompressionMode(
  extension: string,
): StaticCompressionMode | null {
  return COMPRESSION_MODE_BY_EXTENSION[extension.toLowerCase()] ?? null;
}

function parseQualityParam(rawValue: string): number | null {
  const trimmed = rawValue.trim();
  if (!QVALUE_PATTERN.test(trimmed)) {
    return null;
  }
  return Number(trimmed);
}

function parseAcceptEncodingParams(
  rawParams: readonly string[],
): number | null {
  let weight = 1;
  let sawQuality = false;
  for (const rawParam of rawParams) {
    const param = rawParam.trim();
    if (param.length === 0) {
      continue;
    }
    const eqIndex = param.indexOf("=");
    if (eqIndex === -1) {
      if (param.toLowerCase() === "q") {
        return null;
      }
      continue;
    }
    const name = param.slice(0, eqIndex).trim().toLowerCase();
    if (name !== "q") {
      continue;
    }
    if (sawQuality) {
      return null;
    }
    const parsed = parseQualityParam(param.slice(eqIndex + 1));
    if (parsed === null) {
      return null;
    }
    sawQuality = true;
    weight = parsed;
  }
  return weight;
}

function parseAcceptEncodingItem(
  rawItem: string,
): ParsedAcceptEncodingItem | null {
  const trimmed = rawItem.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const [rawCoding, ...rawParams] = trimmed.split(";");
  const coding = (rawCoding ?? "").trim().toLowerCase();
  if (!TOKEN_OR_WILDCARD_PATTERN.test(coding)) {
    return null;
  }
  const weight = parseAcceptEncodingParams(rawParams);
  if (weight === null) {
    return null;
  }
  return { coding, weight };
}

export function negotiateStaticContentEncoding(
  acceptEncoding: string | undefined,
): StaticContentEncoding | null {
  if (acceptEncoding === undefined || acceptEncoding.trim().length === 0) {
    return null;
  }
  const explicitWeights = new Map<string, number>();
  for (const part of acceptEncoding.split(",")) {
    const parsed = parseAcceptEncodingItem(part);
    if (parsed !== null) {
      explicitWeights.set(parsed.coding, parsed.weight);
    }
  }
  const wildcardWeight = explicitWeights.get("*") ?? 0;
  const brWeight = explicitWeights.get("br") ?? wildcardWeight;
  const gzipWeight = explicitWeights.get("gzip") ?? wildcardWeight;
  const identityWeight = explicitWeights.get("identity") ?? 0;

  const bestEncoding: StaticContentEncoding | null =
    brWeight >= gzipWeight
      ? brWeight > 0
        ? "br"
        : null
      : gzipWeight > 0
        ? "gzip"
        : null;
  if (bestEncoding === null) {
    return null;
  }
  const bestWeight = bestEncoding === "br" ? brWeight : gzipWeight;
  return identityWeight > bestWeight ? null : bestEncoding;
}

function compressStaticBytes(
  raw: Uint8Array,
  encoding: StaticContentEncoding,
  mode: StaticCompressionMode,
): Uint8Array {
  if (encoding === "br") {
    const brotliMode =
      mode === "text"
        ? zlibConstants.BROTLI_MODE_TEXT
        : zlibConstants.BROTLI_MODE_GENERIC;
    return new Uint8Array(
      brotliCompressSync(raw, {
        params: {
          [zlibConstants.BROTLI_PARAM_MODE]: brotliMode,
          [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
        },
      }),
    );
  }
  return new Uint8Array(gzipSync(raw, { level: GZIP_LEVEL }));
}

function buildCacheKey(
  realPath: string,
  encoding: StaticContentEncoding,
): string {
  return `${realPath}\0${encoding}`;
}

export function createStaticCompressionCache(
  maxEntries: number = DEFAULT_MAX_CACHE_ENTRIES,
): StaticCompressionCache {
  const limit = Number.isFinite(maxEntries)
    ? Math.max(0, Math.trunc(maxEntries))
    : DEFAULT_MAX_CACHE_ENTRIES;
  const entries = new Map<string, CachedEntry>();

  return {
    readCompressed(file, encoding, mode, readRaw): Uint8Array {
      const key = buildCacheKey(file.realPath, encoding);
      const cached = entries.get(key);
      if (
        cached !== undefined &&
        cached.mtimeMs === file.mtimeMs &&
        cached.size === file.size
      ) {
        entries.delete(key);
        entries.set(key, cached);
        return cached.body;
      }
      if (cached !== undefined) {
        entries.delete(key);
      }
      const siblingKey = buildCacheKey(
        file.realPath,
        encoding === "br" ? "gzip" : "br",
      );
      const sibling = entries.get(siblingKey);
      if (
        sibling !== undefined &&
        (sibling.mtimeMs !== file.mtimeMs || sibling.size !== file.size)
      ) {
        entries.delete(siblingKey);
      }
      const raw = readRaw();
      const body = compressStaticBytes(raw, encoding, mode);
      if (limit > 0 && raw.byteLength === file.size) {
        while (entries.size >= limit) {
          const oldestKey = entries.keys().next().value;
          if (oldestKey === undefined) {
            break;
          }
          entries.delete(oldestKey);
        }
        entries.set(key, {
          mtimeMs: file.mtimeMs,
          size: file.size,
          body,
        });
      }
      return body;
    },
  };
}
