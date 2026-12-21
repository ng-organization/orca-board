import { brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { Hono } from "hono";
import { expect, it } from "vitest";
import {
  createJsonCompressionMiddleware,
  DEFAULT_JSON_COMPRESSION_MIN_BYTES,
  mergeVaryAcceptEncoding,
} from "./http-json-compression.ts";

function buildJsonOfExactByteLength(byteLength: number): string {
  const prefix = '{"padding":"';
  const suffix = '"}';
  const fillerLength = byteLength - prefix.length - suffix.length;
  return `${prefix}${"a".repeat(fillerLength)}${suffix}`;
}

function createTestApp(minBytes?: number): Hono {
  const app = new Hono();
  app.use(
    "*",
    createJsonCompressionMiddleware(
      minBytes === undefined ? undefined : { minBytes },
    ),
  );
  return app;
}

it("mergeVaryAcceptEncoding merges existing tokens safely without duplicates and preserves wildcard", () => {
  expect(mergeVaryAcceptEncoding(null)).toBe("Accept-Encoding");
  expect(mergeVaryAcceptEncoding("")).toBe("Accept-Encoding");
  expect(mergeVaryAcceptEncoding("   ")).toBe("Accept-Encoding");
  expect(mergeVaryAcceptEncoding("Origin")).toBe("Origin, Accept-Encoding");
  expect(mergeVaryAcceptEncoding("Origin, Authorization")).toBe(
    "Origin, Authorization, Accept-Encoding",
  );
  expect(mergeVaryAcceptEncoding("accept-encoding")).toBe("accept-encoding");
  expect(mergeVaryAcceptEncoding("Origin, Accept-Encoding")).toBe(
    "Origin, Accept-Encoding",
  );
  expect(mergeVaryAcceptEncoding("Origin, , accept-encoding , ")).toBe(
    "Origin, accept-encoding",
  );
  expect(mergeVaryAcceptEncoding("*")).toBe("*");
  expect(mergeVaryAcceptEncoding("Origin, *")).toBe("*");
});

it("respects the 1024-byte threshold boundary and preserves uncompressed body when under threshold", async () => {
  const app = createTestApp();
  const underPayload = buildJsonOfExactByteLength(
    DEFAULT_JSON_COMPRESSION_MIN_BYTES - 1,
  );
  const exactPayload = buildJsonOfExactByteLength(
    DEFAULT_JSON_COMPRESSION_MIN_BYTES,
  );
  app.get("/under", () => new Response(underPayload, {
    headers: { "content-type": "application/json; charset=utf-8" },
  }));
  app.get("/exact", () => new Response(exactPayload, {
    headers: { "content-type": "application/json; charset=utf-8" },
  }));

  const underRes = await app.request("/under", {
    headers: { "accept-encoding": "br, gzip" },
  });
  expect(underRes.status).toBe(200);
  expect(underRes.headers.get("content-encoding")).toBeNull();
  expect(await underRes.text()).toBe(underPayload);

  const exactRes = await app.request("/exact", {
    headers: { "accept-encoding": "br, gzip" },
  });
  expect(exactRes.status).toBe(200);
  expect(exactRes.headers.get("content-encoding")).toBe("br");
  const compressed = new Uint8Array(await exactRes.arrayBuffer());
  expect(exactRes.headers.get("content-length")).toBe(String(compressed.byteLength));
  expect(brotliDecompressSync(compressed).toString("utf8")).toBe(exactPayload);
});

it("skips compression for HEAD, 204, 304, empty body, and pre-encoded responses", async () => {
  const app = createTestApp();
  const largeJson = buildJsonOfExactByteLength(4096);
  const preEncoded = new Uint8Array(
    gzipSync(Buffer.from(largeJson, "utf8"), { level: 0 }),
  );
  expect(preEncoded.byteLength).toBeGreaterThanOrEqual(
    DEFAULT_JSON_COMPRESSION_MIN_BYTES * 2,
  );

  app.get("/head", () => new Response(largeJson, {
    status: 200,
    headers: { "content-type": "application/json", "content-length": String(largeJson.length) },
  }));
  app.get("/no-content", () => new Response(null, {
    status: 204,
    headers: { "content-type": "application/json" },
  }));
  app.get("/not-modified", () => new Response(null, {
    status: 304,
    headers: { "content-type": "application/json" },
  }));
  app.get("/empty", () => new Response("", {
    status: 200,
    headers: { "content-type": "application/json" },
  }));
  app.get("/pre-encoded", () => new Response(preEncoded, {
    status: 200,
    headers: {
      "content-type": "application/json",
      "content-encoding": "gzip",
      "content-length": String(preEncoded.byteLength),
    },
  }));

  const headers = { "accept-encoding": "br, gzip" };

  const headRes = await app.request("/head", { method: "HEAD", headers });
  expect(headRes.status).toBe(200);
  expect(headRes.headers.get("content-encoding")).toBeNull();

  const res204 = await app.request("/no-content", { headers });
  expect(res204.status).toBe(204);
  expect(res204.headers.get("content-encoding")).toBeNull();

  const res304 = await app.request("/not-modified", { headers });
  expect(res304.status).toBe(304);
  expect(res304.headers.get("content-encoding")).toBeNull();

  const emptyRes = await app.request("/empty", { headers });
  expect(emptyRes.status).toBe(200);
  expect(emptyRes.headers.get("content-encoding")).toBeNull();
  expect(await emptyRes.text()).toBe("");

  const preEncodedRes = await app.request("/pre-encoded", { headers });
  expect(preEncodedRes.status).toBe(200);
  expect(preEncodedRes.headers.get("content-encoding")).toBe("gzip");
  expect(preEncodedRes.headers.get("content-length")).toBe(String(preEncoded.byteLength));
  const body = new Uint8Array(await preEncodedRes.arrayBuffer());
  expect(Buffer.compare(Buffer.from(body), Buffer.from(preEncoded))).toBe(0);
  expect(gunzipSync(body).toString("utf8")).toBe(largeJson);
});

it("merges existing Vary header, weakens strong ETag, and drops Content-MD5 on compressed JSON", async () => {
  const app = createTestApp();
  const largeJson = buildJsonOfExactByteLength(4096);

  app.get("/with-vary", () => new Response(largeJson, {
    headers: {
      "content-type": "application/problem+json; charset=utf-8",
      "content-length": String(largeJson.length),
      vary: "Origin, Authorization",
      etag: '"v1-strong"',
      "content-md5": "stale-md5",
    },
  }));
  app.get("/with-weak-etag", () => new Response(largeJson, {
    headers: {
      "content-type": "application/json",
      vary: "Accept-Encoding",
      etag: 'W/"v1-weak"',
    },
  }));

  const varyRes = await app.request("/with-vary", {
    headers: { "accept-encoding": "gzip" },
  });
  expect(varyRes.status).toBe(200);
  expect(varyRes.headers.get("content-encoding")).toBe("gzip");
  expect(varyRes.headers.get("vary")).toBe("Origin, Authorization, Accept-Encoding");
  expect(varyRes.headers.get("etag")).toBe('W/"v1-strong"');
  expect(varyRes.headers.get("content-md5")).toBeNull();
  const compressed = new Uint8Array(await varyRes.arrayBuffer());
  expect(varyRes.headers.get("content-length")).toBe(String(compressed.byteLength));
  expect(compressed.byteLength).toBeLessThan(largeJson.length);
  expect(gunzipSync(compressed).toString("utf8")).toBe(largeJson);

  const weakRes = await app.request("/with-weak-etag", {
    headers: { "accept-encoding": "br" },
  });
  expect(weakRes.headers.get("content-encoding")).toBe("br");
  expect(weakRes.headers.get("vary")).toBe("Accept-Encoding");
  expect(weakRes.headers.get("etag")).toBe('W/"v1-weak"');
  expect(brotliDecompressSync(new Uint8Array(await weakRes.arrayBuffer())).toString("utf8")).toBe(largeJson);
});

it("skips non-JSON, Cache-Control no-transform, and payloads that do not shrink after compression", async () => {
  const app = createTestApp();
  const lowThresholdApp = createTestApp(16);
  const largeText = "x".repeat(4096);
  const largeJson = buildJsonOfExactByteLength(4096);
  const tinyUnshrinkableJson = '{"k":"0123456789abcdef"}';

  app.get("/plain", () => new Response(largeText, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  }));
  app.get("/no-transform", () => new Response(largeJson, {
    headers: {
      "content-type": "application/json",
      "cache-control": "private, no-transform",
    },
  }));
  lowThresholdApp.get("/no-shrink", () => new Response(tinyUnshrinkableJson, {
    headers: { "content-type": "application/json" },
  }));

  const headers = { "accept-encoding": "br, gzip" };

  const plainRes = await app.request("/plain", { headers });
  expect(plainRes.headers.get("content-encoding")).toBeNull();
  expect(await plainRes.text()).toBe(largeText);

  const noTransformRes = await app.request("/no-transform", { headers });
  expect(noTransformRes.headers.get("content-encoding")).toBeNull();
  expect(await noTransformRes.text()).toBe(largeJson);

  const noShrinkRes = await lowThresholdApp.request("/no-shrink", {
    headers: { "accept-encoding": "gzip" },
  });
  expect(noShrinkRes.headers.get("content-encoding")).toBeNull();
  expect(await noShrinkRes.text()).toBe(tinyUnshrinkableJson);
});

it("honors Accept-Encoding q-values, wildcard, and identity preference via shared negotiation", async () => {
  const app = createTestApp();
  const largeJson = buildJsonOfExactByteLength(4096);
  app.get("/data", () => new Response(largeJson, {
    headers: { "content-type": "application/json" },
  }));

  const preferGzip = await app.request("/data", {
    headers: { "accept-encoding": "br;q=0.2, gzip;q=0.9" },
  });
  expect(preferGzip.headers.get("content-encoding")).toBe("gzip");

  const wildcard = await app.request("/data", {
    headers: { "accept-encoding": "*" },
  });
  expect(wildcard.headers.get("content-encoding")).toBe("br");

  const preferIdentity = await app.request("/data", {
    headers: { "accept-encoding": "identity;q=0.9, br;q=0.5, gzip;q=0.4" },
  });
  expect(preferIdentity.headers.get("content-encoding")).toBeNull();
  expect(await preferIdentity.text()).toBe(largeJson);
});
