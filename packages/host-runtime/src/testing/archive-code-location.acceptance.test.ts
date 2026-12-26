import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import * as contract from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const HOST_RUNTIME_SRC = join(REPO_ROOT, "packages/host-runtime/src");
const CONTRACT_SRC = join(REPO_ROOT, "packages/contract/src");
const NON_SOURCE = /(?:\.test\.tsx?|-test-fixture\.tsx?|\.(?:integration|e2e)-helper\.tsx?)$|(?:^|\/)(?:testing|acceptance|node_modules|dist)\//u;

const USTAR = /ustar/iu;
const TAR_IDENTIFIER = /\b\w*(?:Tar(?![a-z])|TAR(?![A-Z])|\btar(?=[A-Z]))\w*/u;
const SYMLINK_CREATION = /\bsymlink(?:Sync)?\s*\(/u;
const GUNZIP = /\b(?:createGunzip|gunzipSync|createUnzip|unzipSync|DecompressionStream)\b|\bgunzip\s*\(/u;
const FILE_HASH_DEFINITION = /\bfunction\s+computeFileSha256AndSize\b|\b(?:const|let|var)\s+computeFileSha256AndSize\s*[=:]/u;

function listTsFiles(dir: string): string[] {
  return existsSync(dir)
    ? readdirSync(dir, { recursive: true, encoding: "utf8" })
        .filter((rel) => /\.tsx?$/u.test(rel) && !/(?:^|\/)(?:node_modules|dist)\//u.test(rel))
        .map((rel) => join(dir, rel))
    : [];
}

function productionFiles(dir: string): string[] {
  return listTsFiles(dir).filter((file) => !NON_SOURCE.test(relative(REPO_ROOT, file)));
}

function workspaceSourceDirs(group: "apps" | "packages"): string[] {
  const root = join(REPO_ROOT, group);
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name, "src"));
}

function allProductionFiles(): string[] {
  return [...workspaceSourceDirs("apps"), ...workspaceSourceDirs("packages"), join(REPO_ROOT, "tools")].flatMap(productionFiles);
}

function matching(files: readonly string[], pattern: RegExp): string[] {
  return files.filter((file) => pattern.test(readFileSync(file, "utf8"))).map((file) => relative(REPO_ROOT, file)).sort();
}

function commandAndReleaseToolFiles(): string[] {
  const toolsRoot = join(REPO_ROOT, "tools");
  const releaseEntries = readdirSync(toolsRoot)
    .filter((name) => /^release-.*\.ts$/u.test(name))
    .map((name) => join(toolsRoot, name))
    .filter((file) => !NON_SOURCE.test(relative(REPO_ROOT, file)));
  return [...productionFiles(join(REPO_ROOT, "apps/cli/src")), ...productionFiles(join(toolsRoot, "release")), ...releaseEntries];
}

function testBodyHash(text: string): string {
  const body = text
    .replace(/\r\n/gu, "\n")
    .replace(/^import\s[\s\S]*?from\s*["'][^"']+["'];?[ \t]*\n/gmu, "")
    .trim();
  return createHash("sha256").update(body).digest("hex");
}

function hostRuntimeTestsWithBody(hash: string): string[] {
  return listTsFiles(HOST_RUNTIME_SRC)
    .filter((file) => file.endsWith(".test.ts") && testBodyHash(readFileSync(file, "utf8")) === hash)
    .map((file) => relative(REPO_ROOT, file));
}

const TAR_INSPECT_TEST_BODY = "b486a57b29ede116679b6bbb41c7d7f50d8dcff92a60ad4b160a91ce83a9edc5";
const TAR_AUDIT3_TEST_BODY = "d62740d5e3a77145625fed6a0f1fa78f990800eb67c731c5c0f35f456f2cc0bb";

it("criterion 1: packages/contract has no tar source files and no tar code", () => {
  const files = listTsFiles(CONTRACT_SRC);
  expect(files.length).toBeGreaterThan(0);
  expect(files.map((file) => relative(CONTRACT_SRC, file)).filter((rel) => /(?:^|\/)tar(?:-|\/|\.)/u.test(rel))).toEqual([]);
  expect(matching(files, USTAR)).toEqual([]);
  expect(matching(files, TAR_IDENTIFIER)).toEqual([]);
});

it("criterion 1: @orca-board/contract exports nothing tar-related", () => {
  const exportNames = Object.keys(contract);
  expect(exportNames.length).toBeGreaterThan(0);
  expect(exportNames.filter((name) => TAR_IDENTIFIER.test(name))).toEqual([]);
});

it("criterion 1: one tar codec, and it lives in packages/host-runtime", () => {
  const codecFiles = matching(allProductionFiles(), USTAR);
  expect(codecFiles).not.toEqual([]);
  expect(codecFiles.filter((file) => !file.startsWith("packages/host-runtime/src/"))).toEqual([]);
});

it("criterion 1: one write-to-disk extractor, and it lives in packages/host-runtime", () => {
  const hostRuntime = productionFiles(HOST_RUNTIME_SRC);
  expect(matching(hostRuntime, SYMLINK_CREATION)).toHaveLength(1);
  expect(matching(hostRuntime, GUNZIP)).not.toEqual([]);
});

it("criterion 1: the command tool and the release tool have no write-to-disk extractor, gunzip pipeline or read-only archive check of their own", () => {
  const files = commandAndReleaseToolFiles();
  expect(files.length).toBeGreaterThan(0);
  expect(matching(files, SYMLINK_CREATION)).toEqual([]);
  expect(matching(files, GUNZIP)).toEqual([]);
  expect(matching(files, USTAR)).toEqual([]);
});

it("criterion 2: the former contract tar-inspect test moved into a host-runtime feature folder with its body unchanged", () => {
  const found = hostRuntimeTestsWithBody(TAR_INSPECT_TEST_BODY);
  expect(found).toHaveLength(1);
  expect(dirname(found[0] ?? "")).not.toBe("packages/host-runtime/src");
});

it("criterion 2: the former tar-audit3-repro test sits next to the inspectTarBuffer source, renamed <tested file>.<scene>.test.ts, body unchanged", () => {
  const found = hostRuntimeTestsWithBody(TAR_AUDIT3_TEST_BODY);
  expect(found).toHaveLength(1);
  const file = join(REPO_ROOT, found[0] ?? "");
  const name = basename(file);
  expect(name).not.toMatch(/audit|repro|segment|review|regression/iu);
  const parts = name.slice(0, -".test.ts".length).split(".");
  expect(parts.length).toBeGreaterThanOrEqual(2);
  const testedFile = join(dirname(file), `${parts[0] ?? ""}.ts`);
  expect(existsSync(testedFile)).toBe(true);
  expect(readFileSync(testedFile, "utf8")).toMatch(/\bfunction\s+inspectTarBuffer\b|\binspectTarBuffer\s*=/u);
});

it("criterion 4: computeFileSha256AndSize is defined exactly once, in packages/host-runtime", () => {
  const definitions = matching(allProductionFiles(), FILE_HASH_DEFINITION);
  expect(definitions).toHaveLength(1);
  expect(definitions[0]).toMatch(/^packages\/host-runtime\/src\//u);
});

it("criterion 4: the host-runtime entry exports computeFileSha256AndSize returning the file's SHA-256 and size", async () => {
  const hostRuntime: Record<string, unknown> = { ...(await import("../index.ts")) };
  const compute = hostRuntime["computeFileSha256AndSize"];
  expect(typeof compute).toBe("function");
  const dir = mkdtempSync(join(tmpdir(), "orca-accept-file-hash-"));
  try {
    const bytes = Buffer.alloc(300 * 1024, 0x5a);
    const file = join(dir, "artifact.bin");
    writeFileSync(file, bytes);
    const raw: unknown = typeof compute === "function" ? await Reflect.apply(compute, undefined, [file]) : null;
    const parsed = z.object({ sha256: z.string(), sizeBytes: z.number() }).safeParse(raw);
    expect(parsed.data).toEqual({ sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.length });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
