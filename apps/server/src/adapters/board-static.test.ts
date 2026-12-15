import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

describe("board static asset reader", () => {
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
});
