import { promisify } from "node:util";
import {
  brotliCompress,
  constants as zlibConstants,
  gzip,
} from "node:zlib";
import type { MiddlewareHandler } from "hono";
import {
  negotiateContentEncoding,
  type HttpContentEncoding,
} from "../shared/http-content-encoding.ts";

export interface JsonCompressionOptions {
  readonly minBytes?: number;
}

export const DEFAULT_JSON_COMPRESSION_MIN_BYTES = 1024;
const DYNAMIC_JSON_BROTLI_QUALITY = 4;
const DYNAMIC_JSON_GZIP_LEVEL = 6;
const CONTENT_LENGTH_PATTERN = /^\d+$/u;

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

function isCompressibleJsonContentType(contentType: string | null): boolean {
  if (contentType === null) {
    return false;
  }
  const semiIndex = contentType.indexOf(";");
  const mediaType = (
    semiIndex === -1 ? contentType : contentType.slice(0, semiIndex)
  )
    .trim()
    .toLowerCase();
  if (mediaType === "text/event-stream") {
    return false;
  }
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

function hasNoTransformDirective(cacheControl: string | null): boolean {
  if (cacheControl === null || cacheControl.trim().length === 0) {
    return false;
  }
  return cacheControl
    .split(",")
    .some((directive) => directive.trim().toLowerCase() === "no-transform");
}

function parseKnownContentLength(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (!CONTENT_LENGTH_PATTERN.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function mergeVaryAcceptEncoding(existing: string | null): string {
  if (existing === null || existing.trim().length === 0) {
    return "Accept-Encoding";
  }
  const tokens = existing
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (tokens.length === 0) {
    return "Accept-Encoding";
  }
  if (tokens.includes("*")) {
    return "*";
  }
  if (tokens.some((token) => token.toLowerCase() === "accept-encoding")) {
    return tokens.join(", ");
  }
  return [...tokens, "Accept-Encoding"].join(", ");
}

function shouldSkipJsonCompression(
  method: string,
  response: Response,
  minBytes: number,
): boolean {
  if (method.toUpperCase() === "HEAD") {
    return true;
  }
  if (
    response.status === 204 ||
    response.status === 304 ||
    (response.status >= 100 && response.status < 200)
  ) {
    return true;
  }
  if (response.body === null) {
    return true;
  }
  const existingEncoding = response.headers.get("content-encoding");
  if (existingEncoding !== null && existingEncoding.trim().length > 0) {
    return true;
  }
  if (hasNoTransformDirective(response.headers.get("cache-control"))) {
    return true;
  }
  if (!isCompressibleJsonContentType(response.headers.get("content-type"))) {
    return true;
  }
  const knownLength = parseKnownContentLength(
    response.headers.get("content-length"),
  );
  return knownLength !== null && knownLength < minBytes;
}

async function compressJsonBytes(
  raw: Uint8Array,
  encoding: HttpContentEncoding,
): Promise<Uint8Array<ArrayBuffer>> {
  if (encoding === "br") {
    const buffer = await brotliCompressAsync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_QUALITY]: DYNAMIC_JSON_BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
      },
    });
    return new Uint8Array(buffer);
  }
  const buffer = await gzipAsync(raw, { level: DYNAMIC_JSON_GZIP_LEVEL });
  return new Uint8Array(buffer);
}

function buildUncompressedResponse(
  original: Response,
  raw: Uint8Array<ArrayBuffer>,
): Response {
  return new Response(raw, {
    status: original.status,
    statusText: original.statusText,
    headers: new Headers(original.headers),
  });
}

function applyCompressedHeaders(
  headers: Headers,
  compressedByteLength: number,
  encoding: HttpContentEncoding,
): void {
  headers.set("content-encoding", encoding);
  headers.set("content-length", String(compressedByteLength));
  headers.set("vary", mergeVaryAcceptEncoding(headers.get("vary")));
  headers.delete("content-md5");
  const etag = headers.get("etag");
  if (etag !== null) {
    const trimmedEtag = etag.trim();
    if (trimmedEtag.length > 0 && !trimmedEtag.startsWith("W/")) {
      headers.set("etag", `W/${trimmedEtag}`);
    }
  }
}

export function createJsonCompressionMiddleware(
  options?: JsonCompressionOptions,
): MiddlewareHandler {
  const rawMinBytes = options?.minBytes ?? DEFAULT_JSON_COMPRESSION_MIN_BYTES;
  const minBytes = Number.isFinite(rawMinBytes)
    ? Math.max(1, Math.trunc(rawMinBytes))
    : DEFAULT_JSON_COMPRESSION_MIN_BYTES;

  return async (c, next) => {
    await next();
    const response = c.res;
    if (shouldSkipJsonCompression(c.req.method, response, minBytes)) {
      return;
    }
    const encoding = negotiateContentEncoding(c.req.header("accept-encoding"));
    if (encoding === null) {
      return;
    }
    const raw = new Uint8Array(await response.arrayBuffer());
    if (raw.byteLength < minBytes) {
      c.res = buildUncompressedResponse(response, raw);
      return;
    }
    const compressed = await compressJsonBytes(raw, encoding);
    if (compressed.byteLength >= raw.byteLength) {
      c.res = buildUncompressedResponse(response, raw);
      return;
    }
    c.res = new Response(compressed, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
    applyCompressedHeaders(c.res.headers, compressed.byteLength, encoding);
  };
}
