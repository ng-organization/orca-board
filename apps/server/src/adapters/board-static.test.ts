import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { createBoardStaticAssetReader } from "./board-static.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-board-static-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

it("serves index.html, hashed assets, SPA routes, and blocks path traversal", () => {
  const root = makeTempDir();
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "index.html"), "<html>ok</html>", "utf8");
  writeFileSync(join(root, "manifest.webmanifest"), '{"name":"orca-board"}', "utf8");
  writeFileSync(join(root, "assets", "app.js"), "console.log(1);", "utf8");
  writeFileSync(join(root, "..", "outside.txt"), "secret", "utf8");

  const reader = createBoardStaticAssetReader(root);
  expect(reader).not.toBeNull();
  if (reader === null) return;

  const index = reader("/");
  expect(index?.contentType).toContain("text/html");
  expect(index?.cacheControl).toBe("no-store");
  expect(index?.contentEncoding).toBeUndefined();
  expect(index?.varyAcceptEncoding).toBe(true);

  const manifest = reader("/manifest.webmanifest");
  expect(manifest?.contentType).toBe("application/manifest+json; charset=utf-8");
  expect(manifest?.cacheControl).toBe("no-cache");

  const spa = reader("/projects/alpha");
  expect(spa?.contentType).toContain("text/html");

  const js = reader("/assets/app.js");
  expect(js?.contentType).toContain("text/javascript");
  expect(js?.cacheControl).toContain("immutable");

  expect(reader("/assets/missing.js")).toBeNull();
  expect(reader("/../outside.txt")).toBeNull();
  expect(reader("/%2e%2e/outside.txt")).toBeNull();
  expect(reader("/%E0%A4%A")).toBeNull();
});

it("compresses json, webmanifest, svg, txt, mjs, woff, and otf while leaving png and ico uncompressed", () => {
  const root = makeTempDir();
  mkdirSync(join(root, "assets"), { recursive: true });
  const samples: ReadonlyArray<readonly [string, string]> = [
    ["manifest.webmanifest", '{"name":"orca-board","display":"standalone"}'],
    ["config.json", '{"ok":true}'],
    ["logo.svg", '<svg xmlns="http://www.w3.org/2000/svg"></svg>'],
    ["robots.txt", "User-agent: *\nDisallow:\n"],
    ["assets/worker.mjs", "export const ready = true;\n"],
    ["assets/sans.woff", "wOFF-font-sample-payload"],
    ["assets/serif.otf", "OTTO-font-sample-payload"],
  ];
  for (const [rel, content] of samples) {
    writeFileSync(join(root, rel), content, "utf8");
  }
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const icoBytes = Buffer.from([0x00, 0x00, 0x01, 0x00]);
  writeFileSync(join(root, "icon.png"), pngBytes);
  writeFileSync(join(root, "favicon.ico"), icoBytes);

  const reader = createBoardStaticAssetReader(root, { maxCacheEntries: 4 });
  expect(reader).not.toBeNull();
  if (reader === null) return;

  const brDecoded = samples.map(([rel]) => {
    const asset = reader(`/${rel}`, "gzip, br");
    return [
      rel,
      asset?.contentEncoding,
      asset?.varyAcceptEncoding,
      brotliDecompressSync(asset?.body ?? new Uint8Array()).toString("utf8"),
    ] as const;
  });
  expect(brDecoded).toEqual(
    samples.map(([rel, content]) => [rel, "br", true, content] as const),
  );

  const gzAsset = reader("/config.json", "br;q=0, *");
  expect(gzAsset?.contentEncoding).toBe("gzip");
  expect(gunzipSync(gzAsset?.body ?? new Uint8Array()).toString("utf8")).toBe(
    '{"ok":true}',
  );

  const pngAsset = reader("/icon.png", "br, gzip");
  expect(pngAsset?.contentEncoding).toBeUndefined();
  expect(pngAsset?.varyAcceptEncoding).toBeUndefined();
  expect(Buffer.from(pngAsset?.body ?? new Uint8Array()).equals(pngBytes)).toBe(true);

  const icoAsset = reader("/favicon.ico", "br, gzip");
  expect(icoAsset?.contentEncoding).toBeUndefined();
  expect(icoAsset?.varyAcceptEncoding).toBeUndefined();
  expect(Buffer.from(icoAsset?.body ?? new Uint8Array()).equals(icoBytes)).toBe(true);
});
