import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  OwnerQuoteCacheError,
  checkSnapshotHeartbeatFreshness,
  exportPureHashSnapshot,
  openDualOwnerQuoteSession,
  updateOwnerQuoteCache,
  verifyPureHashSnapshot,
} from "../index.ts";

const NOW_MS = Date.parse("2026-12-19T12:00:00.000Z");
const MAX_STALE_MS = 90_000;
const HOUR_MS = 3_600_000;
const TEN_YEARS_MS = 10 * 365 * 86_400_000;
const SAMPLE_QUOTE = "边界测试专用原话用来确认导出快照与双库打开时的安全拒绝逻辑都能生效";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

interface Fixture {
  readonly work: string;
  readonly root: string;
  readonly cacheDir: string;
  readonly localDbPath: string;
  readonly excludeFile: string;
  readonly snapshotDir: string;
  readonly snapshotPath: string;
  readonly snapshotSha256: string;
}

function buildFixture(): Fixture {
  const work = makeTempDir("oq-edge-");
  const root = join(work, "claude");
  const cacheDir = join(work, "cache");
  const excludeFile = join(work, "exclude.txt");
  const transcript = join(root, "projects", "-demo-edge", "session.jsonl");
  mkdirSync(dirname(transcript), { recursive: true });
  const atIso = new Date(NOW_MS - 30_000).toISOString();
  writeFileSync(
    transcript,
    `${JSON.stringify({ type: "user", timestamp: atIso, message: { role: "user", content: SAMPLE_QUOTE } })}\n`,
  );
  updateOwnerQuoteCache({ roots: [root], cacheDir, excludeFile });
  const snapshotDir = join(work, "snapshot");
  mkdirSync(snapshotDir, { mode: 0o700 });
  const snapshotPath = join(snapshotDir, "hub.snapshot.sqlite");
  const { snapshotSha256 } = exportPureHashSnapshot({ cacheDir, snapshotPath });
  return {
    work,
    root,
    cacheDir,
    localDbPath: join(cacheDir, "owner-quote.sqlite"),
    excludeFile,
    snapshotDir,
    snapshotPath,
    snapshotSha256,
  };
}

function sha256Hex(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

it("拒绝晚于当前时间超过允许时钟偏差的未来心跳", () => {
  for (const futureTs of [
    NOW_MS + 60_001,
    NOW_MS + HOUR_MS,
    NOW_MS + TEN_YEARS_MS,
    Number.MAX_SAFE_INTEGER,
  ]) {
    expect(
      checkSnapshotHeartbeatFreshness({
        lastHubHeartbeatMs: futureTs,
        nowMs: NOW_MS,
        maxStalenessMs: MAX_STALE_MS,
      }),
    ).toEqual({ fresh: false, reason: "future_heartbeat" });
  }
  expect(
    checkSnapshotHeartbeatFreshness({
      lastHubHeartbeatMs: NOW_MS + 1,
      nowMs: NOW_MS,
      maxStalenessMs: MAX_STALE_MS,
      maxClockSkewMs: 0,
    }),
  ).toEqual({ fresh: false, reason: "future_heartbeat" });
  expect(
    checkSnapshotHeartbeatFreshness({
      lastHubHeartbeatMs: NOW_MS,
      nowMs: NOW_MS,
      maxStalenessMs: MAX_STALE_MS,
      maxClockSkewMs: 0,
    }),
  ).toEqual({ fresh: true });
  expect(
    checkSnapshotHeartbeatFreshness({
      lastHubHeartbeatMs: Number.MAX_SAFE_INTEGER,
      nowMs: Number.MAX_SAFE_INTEGER,
      maxStalenessMs: MAX_STALE_MS,
    }),
  ).toEqual({ fresh: true });
});

it("拒绝非安全整数、小数、负数与非法阈值", () => {
  const cases = [
    { lastHubHeartbeatMs: 1e300, nowMs: NOW_MS, maxStalenessMs: MAX_STALE_MS },
    { lastHubHeartbeatMs: NOW_MS - 10.5, nowMs: NOW_MS, maxStalenessMs: MAX_STALE_MS },
    { lastHubHeartbeatMs: -1, nowMs: NOW_MS, maxStalenessMs: MAX_STALE_MS },
    { lastHubHeartbeatMs: NOW_MS, nowMs: 1e300, maxStalenessMs: MAX_STALE_MS },
    { lastHubHeartbeatMs: NOW_MS, nowMs: NOW_MS + 0.5, maxStalenessMs: MAX_STALE_MS },
    { lastHubHeartbeatMs: NOW_MS, nowMs: -1, maxStalenessMs: MAX_STALE_MS },
    { lastHubHeartbeatMs: NOW_MS, nowMs: NOW_MS, maxStalenessMs: -1 },
    { lastHubHeartbeatMs: NOW_MS, nowMs: NOW_MS, maxStalenessMs: 1.5 },
    { lastHubHeartbeatMs: NOW_MS, nowMs: NOW_MS, maxStalenessMs: 1e300 },
    { lastHubHeartbeatMs: NOW_MS, nowMs: NOW_MS, maxStalenessMs: Number.POSITIVE_INFINITY },
    { lastHubHeartbeatMs: NOW_MS, nowMs: NOW_MS, maxStalenessMs: MAX_STALE_MS, maxClockSkewMs: -1 },
    { lastHubHeartbeatMs: NOW_MS, nowMs: NOW_MS, maxStalenessMs: MAX_STALE_MS, maxClockSkewMs: 1.5 },
    { lastHubHeartbeatMs: NOW_MS, nowMs: NOW_MS, maxStalenessMs: MAX_STALE_MS, maxClockSkewMs: 1e300 },
  ];
  for (const input of cases) {
    const res = checkSnapshotHeartbeatFreshness(input);
    expect(res.fresh).toBe(false);
    expect(res.fresh ? "" : res.reason).toMatch(/\S/u);
  }
});

it("openDualOwnerQuoteSession 在未来时间戳与非安全整数心跳时拒绝打开", () => {
  const fx = buildFixture();
  for (const lastHubHeartbeatMs of [
    NOW_MS + HOUR_MS,
    NOW_MS + TEN_YEARS_MS,
    Number.MAX_SAFE_INTEGER,
    1e300,
    NOW_MS - 100.5,
    -1,
  ]) {
    let caught: unknown;
    try {
      openDualOwnerQuoteSession({
        localCacheDir: fx.cacheDir,
        localRoots: [fx.root],
        excludeFile: fx.excludeFile,
        remoteSnapshotPath: fx.snapshotPath,
        expectedSnapshotSha256: fx.snapshotSha256,
        lastHubHeartbeatMs,
        nowMs: NOW_MS,
        maxStalenessMs: MAX_STALE_MS,
      });
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OwnerQuoteCacheError);
    expect(caught instanceof OwnerQuoteCacheError ? caught.code : "").toBe("snapshot_stale");
  }
});

it("exportPureHashSnapshot 拒绝覆盖本地 owner-quote.sqlite 及其边车文件或软链接", () => {
  const fx = buildFixture();
  const symlinkPath = join(fx.work, "link-to-local.sqlite");
  symlinkSync(fx.localDbPath, symlinkPath);
  const beforeSha = sha256Hex(fx.localDbPath);
  const forbiddenTargets = [
    fx.localDbPath,
    `${fx.localDbPath}-wal`,
    `${fx.localDbPath}-shm`,
    `${fx.localDbPath}-journal`,
    symlinkPath,
  ];
  for (const target of forbiddenTargets) {
    let caught: unknown;
    try {
      exportPureHashSnapshot({ cacheDir: fx.cacheDir, snapshotPath: target });
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OwnerQuoteCacheError);
    expect(caught instanceof OwnerQuoteCacheError ? caught.code : "").toBe("invalid_options");
  }
  expect(sha256Hex(fx.localDbPath)).toBe(beforeSha);
});

it("verifyPureHashSnapshot 拒绝多余视图、触发器、索引与非空 freelist_count", () => {
  const fx = buildFixture();
  const objectCases: readonly { readonly label: string; readonly sql: string }[] = [
    { label: "files-view", sql: "CREATE VIEW files AS SELECT doc_id FROM docs" },
    { label: "extra-trigger", sql: "CREATE TRIGGER tr_docs AFTER INSERT ON docs BEGIN SELECT 1; END" },
    { label: "extra-index", sql: "CREATE INDEX idx_docs_at ON docs (at_ms)" },
  ];
  for (const { label, sql } of objectCases) {
    const path = join(fx.snapshotDir, `${label}.sqlite`);
    copyFileSync(fx.snapshotPath, path);
    const db = new DatabaseSync(path);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
    const res = verifyPureHashSnapshot(path);
    expect(res.ok, label).toBe(false);
    expect(res.ok ? "" : res.reason, label).toMatch(/\S/u);
  }

  const freelistPath = join(fx.snapshotDir, "freelist.sqlite");
  copyFileSync(fx.snapshotPath, freelistPath);
  const db = new DatabaseSync(freelistPath);
  try {
    db.exec("CREATE TABLE scratch (id INTEGER PRIMARY KEY, payload BLOB);");
    db.prepare("INSERT INTO scratch (payload) VALUES (?)").run(Buffer.alloc(32_768, 0x42));
    db.exec("DROP TABLE scratch;");
    const freelist = db.prepare("PRAGMA freelist_count").get()?.["freelist_count"];
    expect(typeof freelist === "number" && freelist > 0).toBe(true);
  } finally {
    db.close();
  }
  expect(verifyPureHashSnapshot(freelistPath)).toEqual({
    ok: false,
    reason: "snapshot_freelist_not_empty",
  });
});
