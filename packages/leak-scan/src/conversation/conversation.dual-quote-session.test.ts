import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import * as leakScanMod from "../index.ts";
import type { PublicMainPosting, PublicMainPostingLookup } from "../index.ts";

// #865 预写测试（ADR 0026 第 3 节第 3 条 / M3a · 远端双库比对与主控机心跳保鲜）。测试即约定，工单没写死的地方这样定：
// - 导出名与快照格式见同目录 conversation.quote-snapshot.test.ts 文件头；预写时导出还不存在，一律按名字现取，
//   同步返回或返回 Promise 都行。
// - checkSnapshotHeartbeatFreshness({ lastHubHeartbeatMs, nowMs, maxStalenessMs }) 返回 { fresh: true } 或
//   { fresh: false, reason }（reason 非空）。nowMs - lastHubHeartbeatMs 恰好等于 maxStalenessMs 仍算新鲜，超过 1 毫秒就过旧；
//   心跳为 null / undefined / 缺字段、非有限数或不是数字，以及 nowMs、maxStalenessMs 为 NaN 时一律 fresh: false。
// - openDualOwnerQuoteSession({ localCacheDir, localRoots, excludeFile?, remoteSnapshotPath, expectedSnapshotSha256?,
//   lastHubHeartbeatMs, nowMs?, maxStalenessMs?, days?, ... }) 成功时返回与 openOwnerQuoteCacheSession 同形的会话对象：
//   checkText(text, lookupPublicMainPostings?) 返回 { matched, mode, proseScoreUnits, unstrippedScoreUnits }，close() 释放两库。
//   失败（心跳缺失或过旧、快照不存在 / 损坏 / 被篡改 / 加回 files 表 / 与 expectedSnapshotSha256 不符）时直接抛错，
//   或返回不带 checkText 的 { ok: false, reason }；绝不静默退回只查本地库。是否过旧只看 lastHubHeartbeatMs，不看快照导出时间。
// - 两库同时比对，任一命中即 matched: true，分数取两库较高者；lookupPublicMainPostings 对两库都生效。
// - 本机缓存照常增量同步 localRoots；主控机快照只读加载，不写入、不替换本机 owner-quote.sqlite，也不改快照文件和所在目录。

type Row = Readonly<Record<string, unknown>>;

const leakScan: Readonly<Record<string, unknown>> = leakScanMod;
const DAY_MS = 86_400_000;
const MAX_STALE_MS = 90_000;
const HEARTBEAT_NOW = Date.parse("2026-12-19T08:00:00.000Z");
const HUB_QUOTE = "主控机这边定下的发布流程要求每次合并之前都先跑完整套检查再让负责人签字确认";
const REMOTE_QUOTE = "远端机器上交代过的事情是夜间任务失败时先保留现场日志再重试并记下重试次数";
const UNRELATED_TEXT = "这段文字只是普通的提交说明，讲的是把按钮颜色从蓝色改成绿色并补了两个单元测试";

const FreshnessSchema = z.object({ fresh: z.boolean(), reason: z.string().optional() });
const ExportResultSchema = z.object({ snapshotSha256: z.string().regex(/^[0-9a-f]{64}$/u) });
const VerdictSchema = z.object({ matched: z.boolean(), proseScoreUnits: z.number(), unstrippedScoreUnits: z.number() });
type Verdict = z.infer<typeof VerdictSchema>;

interface DualSession {
  readonly check: (text: string, lookup?: PublicMainPostingLookup) => Promise<Verdict>;
  readonly close: () => Promise<void>;
}

type OpenOutcome =
  | { readonly kind: "opened"; readonly session: DualSession }
  | { readonly kind: "rejected"; readonly detail: unknown };

interface DualFixture {
  readonly hubRoot: string;
  readonly hubCache: string;
  readonly remoteRoot: string;
  readonly remoteCache: string;
  readonly excludeFile: string;
  readonly snapshotDir: string;
  readonly snapshotPath: string;
  readonly snapshotSha256: string;
  readonly nowMs: number;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function exportedFn(name: string): (...args: readonly unknown[]) => Promise<unknown> {
  const fn = leakScan[name];
  if (typeof fn !== "function") throw new Error(`@orca-board/leak-scan 还没有导出函数 ${name}`);
  return async (...args) => {
    const raw: unknown = Reflect.apply(fn, undefined, args);
    const value: unknown = await raw;
    return value;
  };
}

async function freshness(input: Row): Promise<z.infer<typeof FreshnessSchema>> {
  return FreshnessSchema.parse(await exportedFn("checkSnapshotHeartbeatFreshness")(input));
}

function writeTranscript(root: string, stem: string, messages: readonly string[]): void {
  const file = join(root, "projects", "-home-demo-repo", `${stem}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  const timestamp = new Date(Date.now() - 60_000).toISOString();
  const lines = messages.map((content) => JSON.stringify({ type: "user", timestamp, message: { role: "user", content } }));
  writeFileSync(file, `${lines.join("\n")}\n`);
}

async function buildDual(exportedAtMs?: number): Promise<DualFixture> {
  const work = mkdtempSync(join(tmpdir(), "oq-dual-"));
  tempDirs.push(work);
  const [hubRoot, hubCache] = [join(work, "hub", "claude"), join(work, "hub", "cache")];
  const [remoteRoot, remoteCache] = [join(work, "remote", "claude"), join(work, "remote", "cache")];
  const excludeFile = join(work, "exclude.txt");
  writeTranscript(hubRoot, "hub-s1", [HUB_QUOTE]);
  writeTranscript(remoteRoot, "remote-s1", [REMOTE_QUOTE]);
  leakScanMod.updateOwnerQuoteCache({ roots: [hubRoot], cacheDir: hubCache, excludeFile });
  leakScanMod.updateOwnerQuoteCache({ roots: [remoteRoot], cacheDir: remoteCache, excludeFile });
  const snapshotDir = join(work, "remote", "hub-snapshot");
  mkdirSync(snapshotDir, { mode: 0o700 });
  const snapshotPath = join(snapshotDir, "hub-quote.snapshot.sqlite");
  const input: Row = exportedAtMs === undefined ? { cacheDir: hubCache, snapshotPath } : { cacheDir: hubCache, snapshotPath, exportedAtMs };
  const { snapshotSha256 } = ExportResultSchema.parse(await exportedFn("exportPureHashSnapshot")(input));
  return { hubRoot, hubCache, remoteRoot, remoteCache, excludeFile, snapshotDir, snapshotPath, snapshotSha256, nowMs: Date.now() };
}

function dualOptions(fx: DualFixture, overrides: Row = {}): Row {
  return {
    localCacheDir: fx.remoteCache,
    localRoots: [fx.remoteRoot],
    excludeFile: fx.excludeFile,
    remoteSnapshotPath: fx.snapshotPath,
    expectedSnapshotSha256: fx.snapshotSha256,
    lastHubHeartbeatMs: fx.nowMs - 5_000,
    nowMs: fx.nowMs,
    maxStalenessMs: 60_000,
    ...overrides,
  };
}

function toDualSession(value: unknown): DualSession {
  if (typeof value !== "object" || value === null) throw new Error("openDualOwnerQuoteSession 应返回会话对象");
  const checkText: unknown = Reflect.get(value, "checkText");
  const close: unknown = Reflect.get(value, "close");
  if (typeof checkText !== "function" || typeof close !== "function") throw new Error("会话对象缺 checkText / close");
  return {
    check: async (text, lookup) => {
      const raw: unknown = Reflect.apply(checkText, value, lookup === undefined ? [text] : [text, lookup]);
      return VerdictSchema.parse(await raw);
    },
    close: async () => {
      const raw: unknown = Reflect.apply(close, value, []);
      await raw;
    },
  };
}

async function openDual(options: Row): Promise<OpenOutcome> {
  const open = exportedFn("openDualOwnerQuoteSession");
  let value: unknown;
  try {
    value = await open(options);
  } catch (err: unknown) {
    return { kind: "rejected", detail: err };
  }
  if (typeof value === "object" && value !== null && Reflect.get(value, "ok") === false) {
    return { kind: "rejected", detail: value };
  }
  return { kind: "opened", session: toDualSession(value) };
}

async function openOrFail(options: Row): Promise<DualSession> {
  const outcome = await openDual(options);
  if (outcome.kind === "opened") return outcome.session;
  const detail = outcome.detail instanceof Error ? outcome.detail.message : JSON.stringify(outcome.detail);
  throw new Error(`openDualOwnerQuoteSession 本应打开却拒绝了：${detail}`);
}

async function outcomeKind(options: Row): Promise<OpenOutcome["kind"]> {
  const outcome = await openDual(options);
  if (outcome.kind === "opened") await outcome.session.close();
  return outcome.kind;
}

function publicLookupFor(text: string): PublicMainPostingLookup {
  const k = leakScanMod.DEFAULT_OWNER_QUOTE_SHINGLE_K;
  const tokens = leakScanMod.tokenizeMixedUnits(text);
  const index = new Map<string, readonly PublicMainPosting[]>();
  for (let pos = 0; pos + k <= tokens.length; pos += 1) {
    index.set(leakScanMod.buildShingleKey(tokens, pos, k), [{ blobId: 1, pos }]);
  }
  return (shingleKey) => index.get(shingleKey);
}

function fileState(path: string): Row {
  return { sha: createHash("sha256").update(readFileSync(path)).digest("hex"), mtimeMs: statSync(path).mtimeMs };
}

function tamperSnapshot(fx: DualFixture, sql: string): Row {
  const db = new DatabaseSync(fx.snapshotPath);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
  return { expectedSnapshotSha256: undefined };
}

it("验收4-心跳在 maxStalenessMs 以内（含恰好等于）判为新鲜", async () => {
  const ages = [0, 1_000, MAX_STALE_MS];
  const results = await Promise.all(
    ages.map(async (age) => freshness({ lastHubHeartbeatMs: HEARTBEAT_NOW - age, nowMs: HEARTBEAT_NOW, maxStalenessMs: MAX_STALE_MS })),
  );
  expect(results.map((result) => result.fresh)).toEqual([true, true, true]);
});

it("验收4-心跳缺失、非法或超过 maxStalenessMs（主控机休眠或断线）一律 fresh: false 并给出原因", async () => {
  const base = { nowMs: HEARTBEAT_NOW, maxStalenessMs: MAX_STALE_MS };
  const cases: readonly Row[] = [
    { ...base, lastHubHeartbeatMs: HEARTBEAT_NOW - MAX_STALE_MS - 1 },
    { ...base, lastHubHeartbeatMs: HEARTBEAT_NOW - 6 * 3_600_000 },
    { ...base, lastHubHeartbeatMs: null },
    { ...base, lastHubHeartbeatMs: undefined },
    base,
    { ...base, lastHubHeartbeatMs: Number.NaN },
    { ...base, lastHubHeartbeatMs: Number.POSITIVE_INFINITY },
    { ...base, lastHubHeartbeatMs: Number.NEGATIVE_INFINITY },
    { ...base, lastHubHeartbeatMs: String(HEARTBEAT_NOW) },
    { ...base, lastHubHeartbeatMs: HEARTBEAT_NOW, nowMs: Number.NaN },
    { ...base, lastHubHeartbeatMs: HEARTBEAT_NOW, maxStalenessMs: Number.NaN },
  ];
  const results = await Promise.all(cases.map(async (input) => freshness(input)));
  expect(results.map((result) => result.fresh)).toEqual(cases.map(() => false));
  expect(results.filter((result) => (result.reason ?? "").trim() === "")).toEqual([]);
});

it("验收3-主控机快照里的原话与远端本机原话都能检出，无关文本不误报，分数不低于单库", async () => {
  const fx = await buildDual();
  const common = { excludeFile: fx.excludeFile, nowMs: fx.nowMs };
  const localOnly = leakScanMod.openOwnerQuoteCacheSession({ ...common, roots: [fx.remoteRoot], cacheDir: fx.remoteCache });
  const hubOnly = leakScanMod.openOwnerQuoteCacheSession({ ...common, roots: [fx.hubRoot], cacheDir: fx.hubCache });
  const session = await openOrFail(dualOptions(fx));
  try {
    expect(localOnly.checkText(HUB_QUOTE).matched).toBe(false);
    const hub = await session.check(HUB_QUOTE);
    const remote = await session.check(REMOTE_QUOTE);
    const embedded = await session.check(`提交说明如下：${HUB_QUOTE}。另外顺手修了排版。`);
    expect([hub.matched, remote.matched, embedded.matched]).toEqual([true, true, true]);
    expect((await session.check(UNRELATED_TEXT)).matched).toBe(false);
    expect((await session.check("Bump the button color and add two unit tests.")).matched).toBe(false);
    expect(hub.proseScoreUnits).toBeGreaterThanOrEqual(hubOnly.checkText(HUB_QUOTE).proseScoreUnits);
    expect(remote.proseScoreUnits).toBeGreaterThanOrEqual(localOnly.checkText(REMOTE_QUOTE).proseScoreUnits);
  } finally {
    await session.close();
    localOnly.close();
    hubOnly.close();
  }
});

it("验收3-lookupPublicMainPostings 对两库都生效：已在公开 main 上的原话不再拦", async () => {
  const fx = await buildDual();
  const session = await openOrFail(dualOptions(fx));
  try {
    expect((await session.check(HUB_QUOTE, publicLookupFor(HUB_QUOTE))).matched).toBe(false);
    expect((await session.check(REMOTE_QUOTE, publicLookupFor(REMOTE_QUOTE))).matched).toBe(false);
    expect((await session.check(HUB_QUOTE, publicLookupFor(REMOTE_QUOTE))).matched).toBe(true);
  } finally {
    await session.close();
  }
});

it("验收3-加载主控机快照不改写远端本机 owner-quote.sqlite、快照文件与所在目录；close() 后本机缓存可立即写入", async () => {
  const fx = await buildDual();
  const localDb = join(fx.remoteCache, "owner-quote.sqlite");
  const snapshot = (): Row => ({
    local: fileState(localDb), localDir: readdirSync(fx.remoteCache).sort(),
    snap: fileState(fx.snapshotPath), snapDir: readdirSync(fx.snapshotDir).sort(),
  });
  const before = snapshot();
  const session = await openOrFail(dualOptions(fx));
  expect((await session.check(HUB_QUOTE)).matched).toBe(true);
  expect((await session.check(REMOTE_QUOTE)).matched).toBe(true);
  await session.close();
  expect(snapshot()).toEqual(before);
  writeTranscript(fx.remoteRoot, "remote-s2", [UNRELATED_TEXT]);
  const synced = leakScanMod.updateOwnerQuoteCache({ roots: [fx.remoteRoot], cacheDir: fx.remoteCache, excludeFile: fx.excludeFile, busyTimeoutMs: 0 });
  expect(synced.files).toBe(2);
});

it("验收4-快照刚导出但主控机心跳过旧（休眠或断线）或缺失时，双库会话拒绝打开", async () => {
  const fx = await buildDual(Date.now());
  expect(await outcomeKind(dualOptions(fx))).toBe("opened");
  const kinds: OpenOutcome["kind"][] = [];
  for (const lastHubHeartbeatMs of [fx.nowMs - 10 * 60_000, fx.nowMs - 60_001, null, undefined, Number.NaN]) {
    kinds.push(await outcomeKind(dualOptions(fx, { lastHubHeartbeatMs })));
  }
  expect(kinds).toEqual(["rejected", "rejected", "rejected", "rejected", "rejected"]);
});

it("验收4-按主控机最后心跳而非快照导出时间判定：快照 30 天前导出但心跳新鲜照常打开并检出", async () => {
  const fx = await buildDual(Date.now() - 30 * DAY_MS);
  const session = await openOrFail(dualOptions(fx));
  try {
    expect((await session.check(HUB_QUOTE)).matched).toBe(true);
  } finally {
    await session.close();
  }
});

const SNAPSHOT_FAULTS: readonly { readonly label: string; readonly apply: (fx: DualFixture) => Row }[] = [
  { label: "快照文件不存在", apply: (fx) => { rmSync(fx.snapshotPath); return {}; } },
  { label: "快照损坏（不是 SQLite）", apply: (fx) => { writeFileSync(fx.snapshotPath, Buffer.alloc(8192, 0x41)); return {}; } },
  { label: "快照与 expectedSnapshotSha256 不符", apply: () => ({ expectedSnapshotSha256: "0".repeat(64) }) },
  { label: "快照 postings 被篡改（不传 expectedSnapshotSha256）", apply: (fx) => tamperSnapshot(fx, "UPDATE postings SET pos = pos + 100000") },
  { label: "快照 docs.at_ms 被篡改（不传 expectedSnapshotSha256）", apply: (fx) => tamperSnapshot(fx, "UPDATE docs SET at_ms = at_ms + 1") },
  { label: "快照被加回 files 表（不传 expectedSnapshotSha256）", apply: (fx) => tamperSnapshot(fx, "CREATE TABLE files (file_id INTEGER PRIMARY KEY, path_hash BLOB)") },
];

it.each(SNAPSHOT_FAULTS)("验收4-「$label」时拒绝打开，绝不退回只查本地库", async ({ apply }) => {
  const fx = await buildDual();
  expect(await outcomeKind(dualOptions(fx))).toBe("opened");
  const overrides = apply(fx);
  const existedBefore = existsSync(fx.snapshotPath);
  expect(await outcomeKind(dualOptions(fx, overrides))).toBe("rejected");
  expect(existsSync(fx.snapshotPath)).toBe(existedBefore);
});
