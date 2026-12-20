import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { expect, it } from "vitest";
import {
  createStaticCompressionCache,
  getStaticCompressionMode,
  negotiateStaticContentEncoding,
} from "./board-static-compression.ts";

it("getStaticCompressionMode classifies text, font/generic, and incompressible extensions case-insensitively", () => {
  const cases: ReadonlyArray<readonly [string, string | null]> = [
    [".html", "text"],
    [".HTML", "text"],
    [".webmanifest", "text"],
    [".js", "text"],
    [".mjs", "text"],
    [".css", "text"],
    [".json", "text"],
    [".svg", "text"],
    [".txt", "text"],
    [".woff2", "generic"],
    [".woff", "generic"],
    [".ttf", "generic"],
    [".otf", "generic"],
    [".png", null],
    [".ico", null],
    [".bin", null],
    ["", null],
  ];
  expect(cases.map(([ext]) => [ext, getStaticCompressionMode(ext)])).toEqual(
    cases,
  );
});

it("negotiateStaticContentEncoding follows RFC 9110 weights, br tie-break priority, wildcard *, and identity preferences", () => {
  const cases: ReadonlyArray<
    readonly [string | undefined, "br" | "gzip" | null]
  > = [
    [undefined, null],
    ["", null],
    ["   ", null],
    ["identity", null],
    ["deflate, zstd", null],
    ["gzip, br", "br"],
    ["br, gzip", "br"],
    ["GZIP, BR", "br"],
    ["gzip", "gzip"],
    ["br", "br"],
    ["br;q=0, gzip", "gzip"],
    ["br;q=0.000, gzip;q=0.100", "gzip"],
    ["br;q=0.2, gzip;q=0.9", "gzip"],
    ["br;q=0.8, gzip;q=0.8", "br"],
    ["br;q=0, gzip;q=0", null],
    ["*", "br"],
    ["*;q=0.5", "br"],
    ["*;q=0", null],
    ["br;q=0, *", "gzip"],
    ["br;q=0.3, *;q=0.8", "gzip"],
    ["gzip;q=0.3, *;q=0.8", "br"],
    ["br;q=0, gzip;q=0, *", null],
    ["identity, gzip", "gzip"],
    ["identity, *", "br"],
    ["identity;q=0.9, br;q=0.5, gzip;q=0.4", null],
    ["identity;q=0.4, br;q=0.5", "br"],
    ["br ; level=6 ; Q=0.7 , gzip ; foo=bar ; q=0.6", "br"],
    ["br;q=1.5, gzip;q=0.4", "gzip"],
    ["br;q=-0.2, gzip;q=0.4", "gzip"],
    ["br;q=abc, gzip;q=0.4", "gzip"],
    ["br;q=0.1234, gzip;q=0.4", "gzip"],
    ["br;q, gzip;q=0.4", "gzip"],
    ["br;q=, gzip;q=0.4", "gzip"],
    ["br;q=0.9;q=0.8, gzip;q=0.4", "gzip"],
    ["invalid token, gzip", "gzip"],
  ];
  expect(
    cases.map(([header]) => [header, negotiateStaticContentEncoding(header)]),
  ).toEqual(cases);
});

it("createStaticCompressionCache caches per realPath + encoding and evicts oldest LRU entries", () => {
  const encoder = new TextEncoder();
  const cache = createStaticCompressionCache(2);
  let readCount = 0;
  const readText = (content: string) => (): Uint8Array => {
    readCount += 1;
    return encoder.encode(content);
  };

  const fileA = { realPath: "/dist/a.js", mtimeMs: 1_000, size: 11 };
  const brA1 = cache.readCompressed(fileA, "br", "text", readText("hello world"));
  const brA2 = cache.readCompressed(fileA, "br", "text", readText("unused"));
  expect(readCount).toBe(1);
  expect(brA2).toBe(brA1);
  expect(brotliDecompressSync(brA1).toString("utf8")).toBe("hello world");

  const gzA1 = cache.readCompressed(fileA, "gzip", "text", readText("hello world"));
  expect(readCount).toBe(2);
  expect(gunzipSync(gzA1).toString("utf8")).toBe("hello world");

  cache.readCompressed(fileA, "br", "text", readText("unused"));
  expect(readCount).toBe(2);

  const fileB = { realPath: "/dist/b.js", mtimeMs: 2_000, size: 6 };
  cache.readCompressed(fileB, "br", "text", readText("second"));
  expect(readCount).toBe(3);

  cache.readCompressed(fileA, "br", "text", readText("unused"));
  expect(readCount).toBe(3);
  cache.readCompressed(fileA, "gzip", "text", readText("hello world"));
  expect(readCount).toBe(4);
});

it("createStaticCompressionCache invalidates on mtimeMs or size changes and skips caching torn reads", () => {
  const encoder = new TextEncoder();
  const cache = createStaticCompressionCache(8);
  let reads = 0;
  const makeReader = (text: string) => (): Uint8Array => {
    reads += 1;
    return encoder.encode(text);
  };

  const base = { realPath: "/dist/index.html", mtimeMs: 5_000, size: 5 };
  const first = cache.readCompressed(base, "br", "text", makeReader("alpha"));
  expect(brotliDecompressSync(first).toString("utf8")).toBe("alpha");

  const bumpedMtime = { realPath: "/dist/index.html", mtimeMs: 6_000, size: 5 };
  const second = cache.readCompressed(bumpedMtime, "br", "text", makeReader("bravo"));
  expect(brotliDecompressSync(second).toString("utf8")).toBe("bravo");

  const bumpedSize = { realPath: "/dist/index.html", mtimeMs: 6_000, size: 7 };
  const third = cache.readCompressed(bumpedSize, "br", "text", makeReader("charlie"));
  expect(brotliDecompressSync(third).toString("utf8")).toBe("charlie");
  expect(reads).toBe(3);

  const torn = { realPath: "/dist/torn.js", mtimeMs: 7_000, size: 100 };
  const tornOut = cache.readCompressed(torn, "gzip", "text", makeReader("short"));
  expect(gunzipSync(tornOut).toString("utf8")).toBe("short");
  cache.readCompressed(torn, "gzip", "text", makeReader("short"));
  expect(reads).toBe(5);
});
