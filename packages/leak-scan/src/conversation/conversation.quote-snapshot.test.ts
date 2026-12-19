import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import * as leakScanMod from "../index.ts";
import { bloomMayContainHash } from "../shared/shingle-hash.ts";

// #865 预写测试（ADR 0026 第 3 节第 3 条 / M3a · 原话纯哈希快照导出与校验）。测试即约定，工单没写死的地方这样定：
// - 从 packages/leak-scan/src/index.ts 公开导出 exportPureHashSnapshot、verifyPureHashSnapshot、
//   checkSnapshotHeartbeatFreshness、openDualOwnerQuoteSession，定义放在 packages/leak-scan/src/conversation/ 下
//   （工单建议 quote-snapshot.ts）。预写时这些导出还不存在，所以一律按名字现取；函数同步返回或返回 Promise 都行。
// - exportPureHashSnapshot({ cacheDir, snapshotPath, exportedAtMs? })：只读打开 cacheDir 下的 owner-quote.sqlite
//   （不改它的字节和 mtime），先写同目录临时文件，权限 0600，再 rename 原子替换 snapshotPath（目录里不留临时文件）；
//   返回 { snapshotSha256 }，64 位小写 hex。
// - 快照是独立 SQLite，只有三张表（sqlite_ 开头的内部表不算）：meta(key, value)、docs(doc_id, at_ms, has_ts)、
//   postings(hash, pass, doc_id, pos)。meta 只许有 schema_version、hash_key、posting_count、bloom、bloom_sha256、
//   snapshot_sha256，外加可选 exported_at_ms。hash_key 是与本地缓存同一把 16 字节 BLOB 密钥；bloom 是 BLOB，
//   覆盖全部 postings 的 hash（本地缓存够大时本身就有布隆）；bloom_sha256 / snapshot_sha256 存 32 字节原始摘要
//   或 64 位小写 hex 都行，snapshot_sha256 必须等于返回值；docs 条数、postings 条数与 hash 集合与本地缓存一致。
// - snapshot_sha256 只按规范有序内容算（schema_version、hash_key、bloom、bloom_sha256、按 doc_id 排序的 docs、
//   按 (hash, pass, doc_id, pos) 排序的 postings），不含 exported_at_ms：同一份缓存重复导出摘要不变。
// - 快照文件原始字节里不得残留对话文件路径、文件名、files 表的 path_hash / head_hash 或原话正文（空闲页也算）。
// - verifyPureHashSnapshot(snapshotPath, expectedSha256?) 只读校验，返回 { ok: true, ... } 或 { ok: false, reason }，
//   reason 为非空字符串；篡改任一内容、加回 files 表或 docs.file_id、缺必填 meta 键、expectedSha256 不符都返回 ok: false。

type Row = Readonly<Record<string, unknown>>;

const leakScan: Readonly<Record<string, unknown>> = leakScanMod;
const EXPECTED_EXPORTS = [
  "exportPureHashSnapshot",
  "verifyPureHashSnapshot",
  "checkSnapshotHeartbeatFreshness",
  "openDualOwnerQuoteSession",
] as const;
const REQUIRED_META_KEYS = ["schema_version", "hash_key", "posting_count", "bloom", "bloom_sha256", "snapshot_sha256"];
const ALLOWED_META_KEYS: ReadonlySet<string> = new Set([...REQUIRED_META_KEYS, "exported_at_ms"]);
const NETWORK_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'](?:node:)?(?:http|https|http2|net|tls|dns|dgram)(?:\/[^"']*)?["']/mu;

const PRIVATE_CWD = "/home/owner-demo/projects/cobalt-ledger";
const SESSION_STEM = "ses-9c1e-ledger-private";
const READABLE_QUOTES = [
  "所有对外发布的变更说明都必须先经过自动扫描工具逐行核对后再推送出去",
  "审批通过之后的发布包必须附带完整校验清单并且由负责人确认版本号后再上传",
  "夜间批处理任务失败时先保留现场日志再重试并且把重试次数写进值班记录",
] as const;
const EXTRA_QUOTE = "新加的交代是每次切换数据库之前都要先导出一份只读备份再通知值班的人确认";
const FILLER_MESSAGES = 170;
const FILLER_CHARS = 130;

const ExportResultSchema = z.object({ snapshotSha256: z.string().regex(/^[0-9a-f]{64}$/u) });
const VerifyResultSchema = z.object({ ok: z.boolean(), reason: z.string().optional() });
type VerifyResult = z.infer<typeof VerifyResultSchema>;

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

function exportedFn(name: string): (...args: readonly unknown[]) => Promise<unknown> {
  const fn = leakScan[name];
  if (typeof fn !== "function") throw new Error(`@orca-board/leak-scan 还没有导出函数 ${name}`);
  return async (...args) => {
    const raw: unknown = Reflect.apply(fn, undefined, args);
    const value: unknown = await raw;
    return value;
  };
}

async function exportSnapshot(cacheDir: string, snapshotPath: string, exportedAtMs?: number): Promise<string> {
  const input: Row = exportedAtMs === undefined ? { cacheDir, snapshotPath } : { cacheDir, snapshotPath, exportedAtMs };
  return ExportResultSchema.parse(await exportedFn("exportPureHashSnapshot")(input)).snapshotSha256;
}

async function verifySnapshot(snapshotPath: string, expectedSha256?: string): Promise<VerifyResult> {
  const args = expectedSha256 === undefined ? [snapshotPath] : [snapshotPath, expectedSha256];
  return VerifyResultSchema.parse(await exportedFn("verifyPureHashSnapshot")(...args));
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fillerMessages(count: number, seed: number): readonly string[] {
  let state = seed;
  const nextChar = (): string => {
    state = (state * 48_271) % 2_147_483_647;
    return String.fromCodePoint(0x4e00 + (state % 20_000));
  };
  return Array.from({ length: count }, () => Array.from({ length: FILLER_CHARS }, nextChar).join(""));
}

function ownerLine(content: string, atIso: string): string {
  return JSON.stringify({ type: "user", cwd: PRIVATE_CWD, sessionId: SESSION_STEM, timestamp: atIso, message: { role: "user", content } });
}

interface HubFixture {
  readonly work: string;
  readonly root: string;
  readonly cacheDir: string;
  readonly dbPath: string;
  readonly excludeFile: string;
  readonly transcriptPath: string;
  readonly snapshotDir: string;
  readonly snapshotPath: string;
}

function buildHub(): HubFixture {
  const work = makeTempDir("oq-snap-");
  const root = join(work, "claude");
  const cacheDir = join(work, "cache");
  const excludeFile = join(work, "exclude.txt");
  const transcriptPath = join(root, "projects", "-home-owner-demo-projects-cobalt-ledger", `${SESSION_STEM}.jsonl`);
  mkdirSync(dirname(transcriptPath), { recursive: true });
  const atIso = new Date(Date.now() - 60_000).toISOString();
  const messages = [...READABLE_QUOTES, ...fillerMessages(FILLER_MESSAGES, 7)];
  writeFileSync(transcriptPath, `${messages.map((m) => ownerLine(m, atIso)).join("\n")}\n`);
  leakScanMod.updateOwnerQuoteCache({ roots: [root], cacheDir, excludeFile });
  const snapshotDir = join(work, "snapshot");
  mkdirSync(snapshotDir, { mode: 0o700 });
  const snapshotPath = join(snapshotDir, "hub-quote.snapshot.sqlite");
  return { work, root, cacheDir, dbPath: join(cacheDir, "owner-quote.sqlite"), excludeFile, transcriptPath, snapshotDir, snapshotPath };
}

function withDb<T>(path: string, readOnly: boolean, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly });
  try {
    return use(db);
  } finally {
    db.close();
  }
}

function asBytes(value: SQLOutputValue | undefined): Buffer {
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value, "utf8");
  throw new Error("meta 值应为 BLOB 或 TEXT");
}

function metaText(value: SQLOutputValue | undefined): string {
  return typeof value === "number" || typeof value === "bigint" ? String(value) : asBytes(value).toString("utf8");
}

function digestHex(value: SQLOutputValue | undefined): string {
  const bytes = asBytes(value);
  return bytes.byteLength === 32 ? bytes.toString("hex") : bytes.toString("utf8");
}

function metaValues(db: DatabaseSync): ReadonlyMap<string, SQLOutputValue | undefined> {
  const rows = db.prepare("SELECT key, value FROM meta").all();
  return new Map(rows.map((row) => [z.string().parse(row["key"]), row["value"]] as const));
}

function columnNames(db: DatabaseSync, table: string): readonly string[] {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => z.string().parse(row["name"])).sort();
}

function distinctHashes(db: DatabaseSync): readonly bigint[] {
  const stmt = db.prepare("SELECT DISTINCT hash FROM postings ORDER BY hash");
  stmt.setReadBigInts(true);
  return stmt.all().map((row) => z.bigint().parse(row["hash"]));
}

function countRows(db: DatabaseSync, table: string): number {
  return z.number().parse(db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get()?.["cnt"]);
}

function userTables(db: DatabaseSync): readonly string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
  return rows.map((row) => z.string().parse(row["name"])).filter((name) => !name.startsWith("sqlite_"));
}

function rewriteDigest(db: DatabaseSync, key: string, newHex: string): void {
  const current = metaValues(db).get(key);
  const encoded =
    current instanceof Uint8Array
      ? Buffer.from(newHex, current.byteLength === 32 ? "hex" : "utf8")
      : newHex;
  db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(encoded, key);
}

function flipBloomBit(db: DatabaseSync, keepBloomShaInSync: boolean): void {
  const bloom = asBytes(metaValues(db).get("bloom"));
  bloom[0] = (bloom[0] ?? 0) ^ 0x01;
  db.prepare("UPDATE meta SET value = ? WHERE key = 'bloom'").run(bloom);
  if (keepBloomShaInSync) rewriteDigest(db, "bloom_sha256", sha256Hex(bloom));
}

it("验收1-导出权限 0600，原子替换已有旧文件且不留临时文件，只读导出不改本地原话缓存", async () => {
  const hub = buildHub();
  writeFileSync(hub.snapshotPath, "stale snapshot placeholder");
  chmodSync(hub.snapshotPath, 0o644);
  const localBefore = { sha: sha256Hex(readFileSync(hub.dbPath)), mtimeMs: statSync(hub.dbPath).mtimeMs };
  await exportSnapshot(hub.cacheDir, hub.snapshotPath);
  expect(statSync(hub.snapshotPath).mode & 0o777).toBe(0o600);
  expect(readdirSync(hub.snapshotDir)).toEqual([basename(hub.snapshotPath)]);
  expect({ sha: sha256Hex(readFileSync(hub.dbPath)), mtimeMs: statSync(hub.dbPath).mtimeMs }).toEqual(localBefore);
  const walSidecars = new Set(["owner-quote.sqlite-wal", "owner-quote.sqlite-shm"]);
  expect(readdirSync(hub.cacheDir).filter((name) => !walSidecars.has(name))).toEqual(["owner-quote.sqlite"]);
});

it("验收1-快照只剩 meta/docs/postings，docs 无 file_id，meta 只含约定键，密钥、条数与布隆和本地缓存一致", async () => {
  const hub = buildHub();
  const sha = await exportSnapshot(hub.cacheDir, hub.snapshotPath);
  const local = withDb(hub.dbPath, true, (db) => ({
    hashKey: asBytes(metaValues(db).get("hash_key")), docs: countRows(db, "docs"),
    postings: countRows(db, "postings"), hashes: distinctHashes(db),
  }));
  const snap = withDb(hub.snapshotPath, true, (db) => ({
    tables: userTables(db), docsCols: columnNames(db, "docs"), postingsCols: columnNames(db, "postings"),
    meta: metaValues(db), docs: countRows(db, "docs"), postings: countRows(db, "postings"), hashes: distinctHashes(db),
  }));
  expect(snap.tables).toEqual(["docs", "meta", "postings"]);
  expect(snap.docsCols).toEqual(["at_ms", "doc_id", "has_ts"]);
  expect(snap.postingsCols).toEqual(["doc_id", "hash", "pass", "pos"]);
  expect(REQUIRED_META_KEYS.filter((key) => !snap.meta.has(key))).toEqual([]);
  expect([...snap.meta.keys()].filter((key) => !ALLOWED_META_KEYS.has(key))).toEqual([]);
  expect(digestHex(snap.meta.get("snapshot_sha256"))).toBe(sha);
  const bloom = asBytes(snap.meta.get("bloom"));
  expect(digestHex(snap.meta.get("bloom_sha256"))).toBe(sha256Hex(bloom));
  expect(snap.hashes.filter((hash) => !bloomMayContainHash(bloom, hash))).toEqual([]);
  expect(asBytes(snap.meta.get("hash_key")).equals(local.hashKey)).toBe(true);
  expect(metaText(snap.meta.get("posting_count"))).toBe(String(local.postings));
  expect([snap.docs, snap.postings]).toEqual([local.docs, local.postings]);
  expect(snap.hashes).toEqual(local.hashes);
});

it("验收1-快照原始字节不含对话路径、文件名、files 表的 path_hash/head_hash 与原话正文", async () => {
  const hub = buildHub();
  await exportSnapshot(hub.cacheDir, hub.snapshotPath);
  const needles = new Map<string, Buffer>();
  for (const text of [hub.transcriptPath, hub.root, PRIVATE_CWD, SESSION_STEM, basename(hub.transcriptPath)]) {
    needles.set(`utf8:${text}`, Buffer.from(text, "utf8"));
    needles.set(`utf16:${text}`, Buffer.from(text, "utf16le"));
  }
  for (const quote of [...READABLE_QUOTES, ...fillerMessages(3, 7)]) {
    needles.set(`quote:${quote.slice(0, 8)}`, Buffer.from(quote.slice(0, 8), "utf8"));
  }
  const fileBlobs = withDb(hub.dbPath, true, (db) =>
    db.prepare("SELECT path_hash, head_hash FROM files").all().flatMap((row) => [row["path_hash"], row["head_hash"]]),
  );
  for (const [index, blob] of fileBlobs.entries()) {
    if (blob instanceof Uint8Array && blob.byteLength >= 16) needles.set(`files-blob:${String(index)}`, Buffer.from(blob));
  }
  expect([...needles.keys()].filter((label) => label.startsWith("files-blob:")).length).toBeGreaterThan(0);
  const bytes = readFileSync(hub.snapshotPath);
  expect([...needles].filter(([, needle]) => bytes.includes(needle)).map(([label]) => label)).toEqual([]);
});

it("验收1-摘要只按规范内容算：不同导出时间重复导出摘要不变，原话增加后摘要随之改变", async () => {
  const hub = buildHub();
  const first = await exportSnapshot(hub.cacheDir, hub.snapshotPath, Date.parse("2026-12-01T00:00:00.000Z"));
  const second = await exportSnapshot(hub.cacheDir, join(hub.snapshotDir, "again.sqlite"), Date.parse("2026-12-18T00:00:00.000Z"));
  expect(second).toBe(first);
  appendFileSync(hub.transcriptPath, `${ownerLine(EXTRA_QUOTE, new Date().toISOString())}\n`);
  leakScanMod.updateOwnerQuoteCache({ roots: [hub.root], cacheDir: hub.cacheDir, excludeFile: hub.excludeFile });
  const third = await exportSnapshot(hub.cacheDir, hub.snapshotPath);
  expect(third).not.toBe(first);
  expect((await verifySnapshot(hub.snapshotPath, third)).ok).toBe(true);
});

const TAMPERS: readonly { readonly label: string; readonly tamper: (db: DatabaseSync) => void }[] = [
  { label: "postings 位置", tamper: (db) => { db.exec("UPDATE postings SET pos = pos + 100000 WHERE hash = (SELECT MIN(hash) FROM postings)"); } },
  { label: "postings 删行", tamper: (db) => { db.exec("DELETE FROM postings WHERE hash = (SELECT MAX(hash) FROM postings)"); } },
  { label: "docs.at_ms", tamper: (db) => { db.exec("UPDATE docs SET at_ms = at_ms - 86400000 WHERE doc_id = (SELECT MIN(doc_id) FROM docs)"); } },
  { label: "bloom（bloom_sha256 不变）", tamper: (db) => { flipBloomBit(db, false); } },
  { label: "bloom（bloom_sha256 同步改）", tamper: (db) => { flipBloomBit(db, true); } },
  { label: "meta.snapshot_sha256", tamper: (db) => { rewriteDigest(db, "snapshot_sha256", sha256Hex(Buffer.from("tampered"))); } },
  { label: "meta.hash_key", tamper: (db) => { db.prepare("UPDATE meta SET value = ? WHERE key = 'hash_key'").run(Buffer.alloc(16, 0x5a)); } },
  { label: "删掉 meta.schema_version", tamper: (db) => { db.exec("DELETE FROM meta WHERE key = 'schema_version'"); } },
  { label: "加回 files 表", tamper: (db) => { db.exec("CREATE TABLE files (file_id INTEGER PRIMARY KEY, path_hash BLOB NOT NULL, dev INTEGER NOT NULL, ino INTEGER NOT NULL)"); } },
  { label: "docs 加回 file_id 列", tamper: (db) => { db.exec("ALTER TABLE docs ADD COLUMN file_id INTEGER"); } },
];

it("验收2-合法快照通过校验并匹配 expectedSha256，传错 expectedSha256 被拒", async () => {
  const hub = buildHub();
  const sha = await exportSnapshot(hub.cacheDir, hub.snapshotPath);
  expect((await verifySnapshot(hub.snapshotPath)).ok).toBe(true);
  expect((await verifySnapshot(hub.snapshotPath, sha)).ok).toBe(true);
  const wrong = await verifySnapshot(hub.snapshotPath, sha256Hex(Buffer.from("another snapshot")));
  expect(wrong.ok).toBe(false);
  expect(wrong.reason ?? "").toMatch(/\S/u);
});

it.each(TAMPERS)("验收2-篡改「$label」后校验返回 ok: false 并给出原因", async ({ tamper }) => {
  const hub = buildHub();
  const sha = await exportSnapshot(hub.cacheDir, hub.snapshotPath);
  const tamperedPath = join(hub.snapshotDir, "tampered.sqlite");
  copyFileSync(hub.snapshotPath, tamperedPath);
  withDb(tamperedPath, false, tamper);
  const results = [await verifySnapshot(tamperedPath), await verifySnapshot(tamperedPath, sha)];
  expect(results.map((result) => result.ok)).toEqual([false, false]);
  expect(results.filter((result) => (result.reason ?? "").trim() === "")).toEqual([]);
  expect((await verifySnapshot(hub.snapshotPath, sha)).ok).toBe(true);
});

it("验收5-4 个新导出由公开入口给出并定义在 conversation/ 正式代码里，leak-scan 全包零出网模块", () => {
  expect(EXPECTED_EXPORTS.filter((name) => typeof leakScan[name] !== "function")).toEqual([]);
  const conversationDir = join(import.meta.dirname, ".");
  const files = readdirSync(conversationDir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((file) => ({ file, text: readFileSync(join(conversationDir, file), "utf8") }));
  for (const name of EXPECTED_EXPORTS) {
    const definition = new RegExp(`\\bexport\\s+(?:async\\s+)?(?:const|function)\\s+${name}\\b`, "u");
    expect(files.filter(({ text }) => definition.test(text)).map(({ file }) => file), `${name} 应定义在 conversation/ 下`).toHaveLength(1);
  }
  const srcDir = join(import.meta.dirname, "..");
  const sources = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts"));
  expect(sources.length).toBeGreaterThan(20);
  expect(sources.filter((name) => NETWORK_IMPORT.test(readFileSync(join(srcDir, name), "utf8")))).toEqual([]);
});
