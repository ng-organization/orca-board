// #910 验收测试夹具（二）：真后台（startServer）+ #910 端口（work-groups-910-core-test-fixture.ts），全部经 HTTP 调用。
//
// 编排配置：隔离数据目录 config/orchestration.toml（覆盖层，可写 [[account_bindings]]、[roles.*]、[ai_programs.*]）。
// 本机原话索引库：按 packages/leak-scan/src/conversation/quote-cache-schema.ts 的表结构（meta / files / docs / postings）
// 直接用 node:sqlite 建一份极小合法库，放在 resolveDefaultOwnerQuoteCacheDir 的默认位置
// $XDG_CACHE_HOME/orca-board/owner-quote/owner-quote.sqlite。XDG_CACHE_HOME 定为 <隔离家目录>/.cache，同时写进
// configOptions.env 与 process.env（HOME 也指向隔离家目录）：不管后台从哪份环境变量或 homeDir 解析，都落到这份库，绝不碰本机真实缓存。
// quoteIndex: false 时不建库（模拟本机原话索引缺失）。
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, vi } from "vitest";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { createHarness, type Harness } from "./work-groups-805-test-fixture.ts";
import { allSlotRefs } from "./work-groups-855-test-fixture.ts";
import { WiringCore } from "./work-groups-910-core-test-fixture.ts";

export const AGY_MODELS = '[ai_programs.agy]\nmodel_check_command = ["agy", "models", "--plain"]';

const QUOTE_INDEX_SQL = [
  "CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID;",
  "CREATE TABLE files (file_id INTEGER PRIMARY KEY AUTOINCREMENT, path_hash BLOB NOT NULL UNIQUE,",
  "  root_hash BLOB NOT NULL, exclude_hash BLOB NOT NULL, format INTEGER NOT NULL,",
  "  dev INTEGER NOT NULL, ino INTEGER NOT NULL, size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, offset INTEGER NOT NULL,",
  "  head_len INTEGER NOT NULL, head_hash BLOB NOT NULL, role_state INTEGER NOT NULL DEFAULT 0, excluded INTEGER NOT NULL DEFAULT 0);",
  "CREATE TABLE docs (doc_id INTEGER PRIMARY KEY AUTOINCREMENT, file_id INTEGER NOT NULL, at_ms INTEGER NOT NULL, has_ts INTEGER NOT NULL DEFAULT 0);",
  "CREATE INDEX idx_docs_file_id ON docs (file_id);",
  "CREATE TABLE postings (hash INTEGER NOT NULL, pass INTEGER NOT NULL, doc_id INTEGER NOT NULL, pos INTEGER NOT NULL,",
  "  PRIMARY KEY (hash, pass, doc_id, pos)) WITHOUT ROWID;",
].join("\n");

/** 极小合法本机原话索引库：一条 files（带 dev / ino / path_hash，导出的纯哈希快照里必须剥掉）、一条 docs、一条 postings。 */
function writeQuoteIndex(cacheHome: string): void {
  const dir = join(cacheHome, "orca-board", "owner-quote");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, "owner-quote.sqlite"));
  try {
    db.exec(QUOTE_INDEX_SQL);
    const meta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
    const excludeHash = randomBytes(32);
    meta.run("schema_version", Buffer.from("6", "utf8"));
    meta.run("hash_key", randomBytes(16));
    meta.run("posting_count", Buffer.from("1", "utf8"));
    meta.run("exclude_hash", Buffer.from(excludeHash.toString("hex"), "utf8"));
    meta.run("write_gen", Buffer.from("0", "utf8"));
    db.prepare(
      "INSERT INTO files (path_hash, root_hash, exclude_hash, format, dev, ino, size, mtime_ns, offset, head_len, head_hash) VALUES (?, ?, ?, 1, 7, 42, 10, 1, 10, 4, ?)",
    ).run(randomBytes(32), randomBytes(32), excludeHash, randomBytes(32));
    db.prepare("INSERT INTO docs (file_id, at_ms, has_ts) VALUES (1, 1766000000000, 1)").run();
    db.prepare("INSERT INTO postings (hash, pass, doc_id, pos) VALUES (?, 0, 1, 0)").run(1234567890123n);
  } finally {
    db.close();
  }
}

/** 一份 SQLite 文件里的全部用户表名（排序后）。字节先落到本机临时文件再只读打开。 */
export function sqliteTables(data: Buffer): readonly string[] {
  const dir = mkdtempSync(join(tmpdir(), "orca-wg-910-snap-"));
  const file = join(dir, "snapshot.sqlite");
  writeFileSync(file, data, { mode: 0o600 });
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((row) => row["name"]).filter((name): name is string => typeof name === "string" && !name.startsWith("sqlite_")).sort();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface WiringHarness extends Harness {
  readonly wiring: WiringCore;
}

export async function createWiringHarness(): Promise<WiringHarness> {
  const h = await createHarness();
  return { ...h, wiring: new WiringCore(h.core) };
}

const NO_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const stops: (() => Promise<void>)[] = [];
let bootCount = 0;

/** 放进 afterEach（在 #805 的 runCleanups 之前）：停后台、撤销环境变量替身。 */
export async function runWiringCleanups(): Promise<void> {
  while (stops.length > 0) await stops.pop()?.();
  vi.unstubAllEnvs();
}

export interface WiringBoot {
  readonly toml: string;
  readonly quoteIndex?: boolean;
}

export async function bootWiring(h: WiringHarness, opts: WiringBoot): Promise<RunningServer> {
  bootCount += 1;
  const home = join(h.root, `home-910-${String(bootCount)}`);
  const cacheHome = join(home, ".cache");
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(join(home, "config", "orchestration.toml"), `${opts.toml}\n`, "utf8");
  if (opts.quoteIndex !== false) writeQuoteIndex(cacheHome);
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CACHE_HOME", cacheHome);
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0", XDG_CACHE_HOME: cacheHome }, homeDir: home },
    herdrClient: h.wiring.client, herdrDispatch: h.wiring.dispatch, sessionLocator: NO_SESSIONS, boardDistDir: "",
  });
  stops.push(() => server.stop());
  return server;
}

/** 一条 [[account_bindings]]（machineId 一律是 herdr-core 设备 id）。 */
export function binding(machineId: string, alias: string, adapter: string, accountRef?: string): string {
  return [
    "[[account_bindings]]", `machine_id = "${machineId}"`, `account_alias = "${alias}"`, `adapter = "${adapter}"`,
    ...(accountRef !== undefined ? [`account_ref = "${accountRef}"`] : []),
  ].join("\n");
}

/** 拒派：不是 2xx，也不是 401 未登录 / 404 接口不存在，且响应里说明了原因。 */
export function expectRejected(res: ApiResult, label: string, ...reasons: readonly RegExp[]): void {
  const rejected = res.status >= 400 && res.status !== 401 && res.status !== 404;
  expect(rejected, `${label}: expected a refusal (not 2xx/401/404), got HTTP ${String(res.status)}: ${res.text.slice(0, 400)}`).toBe(true);
  for (const reason of reasons) expect(res.text, `${label}: the refusal must explain why`).toMatch(reason);
}

export interface Leftovers {
  readonly sideEffects: readonly string[];
  readonly slots: readonly string[];
}

/** 拒派后不该留下的东西：起角色前的副作用（角色终端、投放、投放目录 / worktree）与 orca-slots 里的持有者 / 排队者。 */
export async function leftovers(h: WiringHarness, server: RunningServer): Promise<Leftovers> {
  return { sideEffects: h.wiring.sideEffects(), slots: await allSlotRefs(server) };
}

export const NOTHING_LEFT: Leftovers = { sideEffects: [], slots: [] };
