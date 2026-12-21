import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveLocalProjectId, deriveRemoteProjectId } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { createNoopLogger, type ServerLogger } from "./logger.ts";
import {
  PROJECT_RESOLUTION_CACHE_FILE_NAME,
  createFileProjectResolutionCacheStore,
} from "./project-resolution-cache.ts";

const tempDirs: string[] = [];

function makeCachePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-proj-cache-unit-"));
  tempDirs.push(dir);
  return join(dir, PROJECT_RESOLUTION_CACHE_FILE_NAME);
}

function makeWarnRecorder() {
  const records: Array<{ readonly event: string; readonly fields?: Readonly<Record<string, unknown>> }> = [];
  const logger: ServerLogger = {
    ...createNoopLogger(),
    warn(event, fields): void {
      records.push({ event, ...(fields !== undefined ? { fields } : {}) });
    },
  };
  return { records, logger };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("writes cache with 0600 permissions and skips redundant disk writes when content is unchanged", () => {
  const filePath = makeCachePath();
  let nowMs = Date.parse("2026-12-20T00:00:00.000Z");
  const store = createFileProjectResolutionCacheStore(filePath, createNoopLogger(), {
    now: () => nowMs,
    touchIntervalMs: 3_600_000,
  });
  const id = deriveRemoteProjectId("https://github.com/org/demo.git");
  if (id === null) throw new Error("expected remote id");

  store.upsertProjectResolutionCache({
    machineCode: "m1",
    cwd: "/work/demo",
    project: { kind: "remote_repo", id, machineCode: null, name: "demo" },
    normalizedRemote: "github.com/org/demo",
    updatedAt: new Date(nowMs).toISOString(),
  });
  const stat1 = statSync(filePath);
  expect(stat1.mode & 0o777).toBe(0o600);

  // Within touchIntervalMs with identical content -> does not rewrite the file (ino stays identical).
  nowMs += 60_000;
  store.upsertProjectResolutionCache({
    machineCode: "m1",
    cwd: "/work/demo",
    project: { kind: "remote_repo", id, machineCode: null, name: "demo" },
    normalizedRemote: "github.com/org/demo",
    updatedAt: new Date(nowMs).toISOString(),
  });
  const stat2 = statSync(filePath);
  expect(stat2.ino).toBe(stat1.ino);
  expect(stat2.mtimeMs).toBe(stat1.mtimeMs);
});

it("evicts expired entries and oldest entries over maxEntries by updatedAt", () => {
  const filePath = makeCachePath();
  let nowMs = Date.parse("2026-12-20T00:00:00.000Z");
  const store = createFileProjectResolutionCacheStore(filePath, createNoopLogger(), {
    now: () => nowMs,
    maxEntries: 2,
    maxEntryAgeMs: 10_000,
  });

  const add = (cwd: string, atMs: number) => {
    store.upsertProjectResolutionCache({
      machineCode: "m1",
      cwd,
      project: { kind: "local", id: deriveLocalProjectId("m1", cwd), machineCode: "m1", name: cwd.slice(1) },
      normalizedRemote: null,
      updatedAt: new Date(atMs).toISOString(),
    });
  };

  add("/repo-old", nowMs);
  add("/repo-mid", nowMs + 2_000);
  add("/repo-new", nowMs + 4_000);
  expect(store.listProjectResolutionCache().map((e) => e.cwd).sort()).toEqual(["/repo-mid", "/repo-new"]);

  // Advance past maxEntryAgeMs for /repo-mid and add /repo-fresh -> /repo-mid evicted on write.
  nowMs += 13_000;
  add("/repo-fresh", nowMs);
  expect(store.listProjectResolutionCache().map((e) => e.cwd).sort()).toEqual(["/repo-fresh", "/repo-new"]);
});

it("recovers safely from corrupted cache JSON without throwing", () => {
  const filePath = makeCachePath();
  writeFileSync(filePath, "{not valid json", { encoding: "utf8", mode: 0o600 });
  const { records, logger } = makeWarnRecorder();
  const store = createFileProjectResolutionCacheStore(filePath, logger);
  expect(store.listProjectResolutionCache()).toEqual([]);
  expect(records).toHaveLength(1);
  expect(records[0]?.event).toBe("project_resolution_cache_error");
  expect(records[0]?.fields?.["op"]).toBe("parse");
});
