import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RELEASE_METADATA_FILENAME,
  deriveBoardBuildId,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { loadInstalledReleaseMetadata } from "./release-metadata.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "orca-release-meta-"));
  tempDirs.push(root);
  return root;
}

function makeMetadata(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    schemaVersion: 1,
    version: "0.4.0",
    releaseSeq: 7,
    tag: "v0.4.0",
    commitSha: "a".repeat(40),
    target: "darwin-arm64",
    nodeVersion: "26.13.1",
    builtAt: "2026-12-18T08:00:00.000Z",
    ...(overrides ?? {}),
  });
}

it("reads release-metadata.json from app root before parent version dir", () => {
  const root = makeRoot();
  const appDir = join(root, "app");
  mkdirSync(appDir, { recursive: true });
  writeFileSync(
    join(root, RELEASE_METADATA_FILENAME),
    makeMetadata({ version: "0.3.0", tag: "v0.3.0", releaseSeq: 3, buildId: "parent-3" }),
  );
  writeFileSync(
    join(appDir, RELEASE_METADATA_FILENAME),
    makeMetadata({ version: "0.4.0", tag: "v0.4.0", releaseSeq: 7, buildId: "app-7" }),
  );

  expect(loadInstalledReleaseMetadata(appDir)).toEqual({
    buildId: "app-7",
    releaseVersion: "0.4.0",
    releaseSeq: 7,
  });
});

it("falls back to parent version dir and preserves null buildId when omitted", () => {
  const root = makeRoot();
  const appDir = join(root, "app");
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(root, RELEASE_METADATA_FILENAME), makeMetadata());

  expect(loadInstalledReleaseMetadata(appDir)).toEqual({
    buildId: null,
    releaseVersion: "0.4.0",
    releaseSeq: 7,
  });
});

it("returns empty metadata when release-metadata.json is absent", () => {
  const root = makeRoot();
  const appDir = join(root, "app");
  mkdirSync(appDir, { recursive: true });

  expect(loadInstalledReleaseMetadata(appDir)).toEqual({
    buildId: null,
    releaseVersion: null,
    releaseSeq: null,
  });
});

it("logs a sanitized warning without leaking paths when metadata is invalid JSON or invalid schema", () => {
  const root = makeRoot();
  const appDir = join(root, "app");
  mkdirSync(appDir, { recursive: true });
  const warnings: Array<{ event: string; fields: Record<string, unknown> | undefined }> = [];
  const logger = {
    warn(event: string, fields?: Record<string, unknown>): void {
      warnings.push({ event, fields });
    },
  };

  writeFileSync(join(appDir, RELEASE_METADATA_FILENAME), "{bad json");
  expect(loadInstalledReleaseMetadata(appDir, logger)).toEqual({
    buildId: null,
    releaseVersion: null,
    releaseSeq: null,
  });

  writeFileSync(
    join(appDir, RELEASE_METADATA_FILENAME),
    makeMetadata({ buildId: "../bad/path" }),
  );
  expect(loadInstalledReleaseMetadata(appDir, logger)).toEqual({
    buildId: null,
    releaseVersion: null,
    releaseSeq: null,
  });

  expect(warnings).toEqual([
    { event: "release_metadata_invalid", fields: { reason: "invalid_json" } },
    { event: "release_metadata_invalid", fields: { reason: "schema_validation_failed" } },
  ]);
  expect(JSON.stringify(warnings)).not.toContain(root);
});

it("derives deterministic buildIds that change when HTML or entry script contents change", () => {
  const html = '<!doctype html><script type="module" src="/assets/index-same.js"></script>';
  expect(deriveBoardBuildId("   ")).toBeNull();
  const first = deriveBoardBuildId(html, ["console.log(1);"]);
  const again = deriveBoardBuildId(html, ["console.log(1);"]);
  const changedScript = deriveBoardBuildId(html, ["console.log(2);"]);
  expect(first).toMatch(/^dist-[0-9a-f]{12}$/u);
  expect(again).toBe(first);
  expect(changedScript).not.toBe(first);
});

it("loads checkout release metadata with releaseVersion=checkout-<shortSha> and releaseSeq=null", () => {
  const root = makeRoot();
  const appDir = join(root, "app");
  mkdirSync(appDir, { recursive: true });
  writeFileSync(
    join(root, RELEASE_METADATA_FILENAME),
    JSON.stringify({
      schemaVersion: 1,
      version: "checkout-0123456789ab",
      releaseSeq: null,
      commitSha: "c".repeat(40),
      target: "darwin-arm64",
      nodeVersion: "26.13.1",
      builtAt: "2026-12-19T00:00:00.000Z",
      buildId: "build-877-checkout",
    }),
  );

  expect(loadInstalledReleaseMetadata(appDir)).toEqual({
    buildId: "build-877-checkout",
    releaseVersion: "checkout-0123456789ab",
    releaseSeq: null,
  });
});
