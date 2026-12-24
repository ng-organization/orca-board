// 验收测试：#1351 流水账存进 SQLite 以后的样子。真 SQLite，临时文件，不起后台。
// 只经两份服务文件导出的函数记和查（口径见 #1351 的留言）：recordEntry(store, entry)、listByIssue / listByTime / listOpen(store, filter)。
// 这几份文件在运行时读取：没写时跑不过，但能过类型检查与 lint。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { SQLITE_MIGRATIONS, runSqliteMigrations } from "../sqlite-migrations.ts";
import { createSqliteStore, type CreateSqliteStoreOptions, type StoragePort } from "../sqlite-store.ts";

const WRITE_MODULE = "../../service/work-journal-write.ts";
const READ_MODULE = "../../service/work-journal-read.ts";
const PROJECT = "repo:0123456789abcdef";
const OTHER_PROJECT = "repo:fedcba9876543210";
const NOW = Date.parse("2026-12-20T08:00:00.000Z");
const hoursAgo = (hours: number): string => new Date(NOW - hours * 3_600_000).toISOString();

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDbFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "orca-work-journal-"));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  return join(dir, "board.sqlite");
}

/** 升级旧库前会先备份，要有地方放。 */
const filesOf = (dbFile: string): CreateSqliteStoreOptions => ({ dbFile, backupsDir: join(dirname(dbFile), "backups") });

function openStore(dbFile: string, options: Partial<CreateSqliteStoreOptions> = {}): StoragePort {
  const store = createSqliteStore({ ...filesOf(dbFile), ...options });
  cleanups.push(() => { store.close(); });
  return store;
}

async function callExport(modulePath: string, name: string, args: readonly unknown[]): Promise<unknown> {
  const loaded: unknown = await import(modulePath);
  const fn: unknown = Reflect.get(Object(loaded), name);
  if (typeof fn !== "function") throw new Error(`${modulePath} 没有导出函数 ${name}`);
  const result: unknown = Reflect.apply(fn, undefined, args);
  return result;
}

const EntrySchema = z.looseObject({ kind: z.string(), id: z.string(), issue: z.number().nullable(), projectId: z.string(), note: z.string().nullable() });
const RecordedSchema = z.object({ status: z.string(), entry: EntrySchema.nullable() });
const ListedSchema = z.looseObject({ entries: z.array(EntrySchema), unrecordedCount: z.number() });
const OpenSchema = z.object({ issues: z.array(z.looseObject({ projectId: z.string(), issue: z.number() })), unrecordedCount: z.number() });

const record = async (store: StoragePort, entry: unknown): Promise<z.infer<typeof RecordedSchema>> =>
  RecordedSchema.parse(await callExport(WRITE_MODULE, "recordEntry", [store, entry]));
const list = async (name: "listByIssue" | "listByTime", store: StoragePort, filter: unknown): Promise<z.infer<typeof ListedSchema>> =>
  ListedSchema.parse(await callExport(READ_MODULE, name, [store, filter]));
const byIssue = (store: StoragePort, issue: number, projectId = PROJECT): Promise<z.infer<typeof ListedSchema>> =>
  list("listByIssue", store, { projectId, issue });
async function openIssues(store: StoragePort, filter: unknown = {}): Promise<string[]> {
  const open = OpenSchema.parse(await callExport(READ_MODULE, "listOpen", [store, filter]));
  return open.issues.map((item) => `${item.projectId}#${String(item.issue)}`).sort();
}

/** 往上报的第 `seq` 笔，编号照设计说明第 2 节的写法。 */
function reported(seq: number, fields: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> {
  const groupId = typeof fields["groupId"] === "string" ? fields["groupId"] : "wg-101-abc123";
  return {
    kind: "reported", id: `${groupId}/m1:t_9#${String(seq)}`, occurredAt: hoursAgo(1), precision: "exact", source: "live",
    projectId: PROJECT, repo: "acme/widgets", groupId, issue: 101, role: "worker", step: "implement", terminalId: "m1:t_9",
    agent: "claude", model: "claude-opus-5-6", prNumber: null, commit: null, note: "改完了", reportKind: "done", isLead: false, ...fields,
  };
}
const handedOver = (seq: number, fields: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> => {
  const base = reported(seq, fields);
  return { ...base, kind: "handed_over", id: `${String(base["id"])}/handed_over`, reportKind: null };
};

it("并发记 50 笔，一笔不少；两条连接抢着送同一编号，只有一笔，返回原来那笔", async () => {
  const dbFile = tempDbFile();
  const [first, second] = [openStore(dbFile), openStore(dbFile)];
  const seqs = [...Array(50).keys()].map((index) => index + 1);

  const results = await Promise.all(seqs.map((seq) => record(seq % 2 === 0 ? first : second, reported(seq))));

  expect(results.filter((result) => result.status === "recorded")).toHaveLength(50);
  const again = await record(first, reported(7, { note: "又送了一次" }));
  expect(again).toMatchObject({ status: "duplicate", entry: { note: "改完了" } });
  const listed = await byIssue(second, 101);
  expect(new Set(listed.entries.map((entry) => entry.id)).size).toBe(50);
  expect(listed.entries).toHaveLength(50);
});

it("唯一的是「类型加编号」：同一个编号换一种类型，是另一笔", async () => {
  const store = openStore(tempDbFile());
  const id = "7b1f3c52-6d0e-4a7b-9c35-0f2f8f0a1b2c";
  for (const kind of ["rework_reason", "mistake"]) {
    expect(await record(store, reported(1, { kind, id, reportKind: null, source: "ai" }))).toMatchObject({ status: "recorded" });
  }
  expect((await byIssue(store, 101)).entries.map((entry) => entry.kind).sort()).toEqual(["mistake", "rework_reason"]);
});

it("关掉再打开同一个库，按单查、按时间查、没做完的单，结果都跟原来一样", async () => {
  const dbFile = tempDbFile();
  const snapshot = async (store: StoragePort): Promise<unknown> => ({
    issue: await byIssue(store, 101), time: await list("listByTime", store, { from: hoursAgo(24), to: hoursAgo(0) }), open: await openIssues(store),
  });
  const before = createSqliteStore(filesOf(dbFile));
  await record(before, reported(1));
  await record(before, handedOver(1));
  const expected = await snapshot(before);
  before.close();

  expect(await snapshot(openStore(dbFile))).toEqual(expected);
  expect(expected).toMatchObject({ issue: { entries: [{}, {}], progress: { done: false } }, open: [`${PROJECT}#101`] });
});

it("两个仓库各有一张同号的单：按项目查不混，没做完的单也分开列", async () => {
  const store = openStore(tempDbFile());
  await record(store, handedOver(1, { note: "甲仓库" }));
  await record(store, handedOver(1, { note: "乙仓库", projectId: OTHER_PROJECT, repo: "acme/gadgets", groupId: "wg-101-def456" }));

  expect((await byIssue(store, 101)).entries.map((entry) => entry.note)).toEqual(["甲仓库"]);
  expect((await byIssue(store, 101, OTHER_PROJECT)).entries.map((entry) => entry.note)).toEqual(["乙仓库"]);
  expect(await openIssues(store)).toEqual([`${PROJECT}#101`, `${OTHER_PROJECT}#101`].sort());
  expect(await openIssues(store, { projectId: OTHER_PROJECT })).toEqual([`${OTHER_PROJECT}#101`]);
});

it("能只查最近 24 小时的合入：按发生时间算，补记进来的旧合入不算，别的类型不带", async () => {
  const store = openStore(tempDbFile());
  // 合入那笔的编号写法由 journal-schemas.ts 定，这里拿能直接写编号的几种类型看时间和类型两道筛选。
  await record(store, handedOver(1, { occurredAt: hoursAgo(2) }));
  await record(store, handedOver(2, { occurredAt: hoursAgo(72), source: "backfill" }));
  await record(store, reported(3, { occurredAt: hoursAgo(2) }));

  const recent = await list("listByTime", store, { from: hoursAgo(24), to: hoursAgo(0), kinds: ["handed_over"] });

  expect(recent.entries.map((entry) => entry.id)).toEqual(["wg-101-abc123/m1:t_9#1/handed_over"]);
  expect(await list("listByTime", store, { from: hoursAgo(24), to: hoursAgo(0), kinds: ["merged"] })).toMatchObject({ entries: [], unrecordedCount: 0 });
  expect((await list("listByTime", store, { from: hoursAgo(96), to: hoursAgo(0) })).entries).toHaveLength(3);
});

/** 在 `recordedAt` 这个时刻记一笔：记下时间由服务自己取当前时间，这里只拨日期。 */
async function recordAt(recordedAt: string, store: StoragePort, entry: unknown): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(recordedAt) });
  try {
    expect(await record(store, entry)).toMatchObject({ status: "recorded", entry: { recordedAt } });
  } finally {
    vi.useRealTimers();
  }
}
const UNKNOWN_TIME = { occurredAt: null, precision: "unknown", source: "backfill" };
const LAST_DAY = { from: hoursAgo(24), to: hoursAgo(0) };

it("没查到发生时间的，记下时间落在时间段里就返回；返回里照实写没查到，不拿记下时间冒充", async () => {
  const store = openStore(tempDbFile());
  await recordAt(hoursAgo(2), store, handedOver(1, UNKNOWN_TIME));

  const { entries } = await list("listByTime", store, LAST_DAY);

  expect(entries).toMatchObject([{ id: "wg-101-abc123/m1:t_9#1/handed_over", occurredAt: null, precision: "unknown", recordedAt: hoursAgo(2) }]);
});

it("没查到发生时间的，记下时间在时间段外（早了、晚了）就不返回", async () => {
  const store = openStore(tempDbFile());
  await recordAt(hoursAgo(30), store, handedOver(1, UNKNOWN_TIME));
  await recordAt(hoursAgo(-6), store, handedOver(2, UNKNOWN_TIME));

  expect((await list("listByTime", store, LAST_DAY)).entries).toEqual([]);
});

it("查到了发生时间的只看发生时间：刚补记的旧事不算最近，事后才记的照样算在发生那天", async () => {
  const store = openStore(tempDbFile());
  await recordAt(hoursAgo(1), store, handedOver(1, { occurredAt: hoursAgo(72), source: "backfill" }));
  await recordAt(hoursAgo(-6), store, handedOver(2, { occurredAt: hoursAgo(2), source: "backfill" }));

  expect((await list("listByTime", store, LAST_DAY)).entries.map((entry) => entry.id)).toEqual(["wg-101-abc123/m1:t_9#2/handed_over"]);
});

it("负责人报了做完的单不再列在没做完里，同组别的单还在", async () => {
  const store = openStore(tempDbFile());
  await record(store, handedOver(1));
  await record(store, handedOver(2, { issue: 102 }));
  expect(await openIssues(store, { groupId: "wg-101-abc123" })).toEqual([`${PROJECT}#101`, `${PROJECT}#102`]);

  await record(store, reported(3, { isLead: true, role: "lead", step: null, occurredAt: hoursAgo(0) }));

  expect(await openIssues(store)).toEqual([`${PROJECT}#102`]);
});

const NEXT_GROUP = "wg-101-zzz999";
/** `hours` 小时前，`groupId` 这个组的一笔。 */
const happened = (hours: number, kind: string, groupId = "wg-101-abc123", fields: Readonly<Record<string, unknown>> = {}) =>
  reported(1, { kind, id: groupId, groupId, occurredAt: hoursAgo(hours), reportKind: null, role: null, step: null, terminalId: null, ...fields });
const workerStarted = (hours: number, groupId: string, terminalId: string) =>
  happened(hours, "role_started", groupId, { id: terminalId, terminalId, role: "worker", step: "implement" });
const disbanded = (hours: number, groupId?: string) => happened(hours, "group_disbanded", groupId, { issue: null });

async function stateOf(store: StoragePort): Promise<unknown> {
  const { progress } = z.looseObject({ progress: z.looseObject({ done: z.boolean(), steps: z.array(z.looseObject({ stage: z.string() })) }) })
    .parse(await byIssue(store, 101));
  return { done: progress.done, stages: progress.steps.map((step) => step.stage), open: await openIssues(store) };
}
const stillAt = (stage: string): unknown => ({ done: false, stages: [stage], open: [`${PROJECT}#101`] });
const FINISHED = { done: true, stages: [], open: [] };

it.each([
  { label: "新组起了工人", next: workerStarted(6, NEXT_GROUP, "m1:t_2"), stage: "coding" },
  { label: "新组刚开组、还没起工人", next: happened(6, "group_started", NEXT_GROUP), stage: "coding" },
])("解散只结束解散的那个组：$label，之后解散旧组，仍没做完；新组也解散了才算完", async ({ next, stage }) => {
  const store = openStore(tempDbFile());
  for (const entry of [happened(9, "group_started"), workerStarted(8, "wg-101-abc123", "m1:t_1"), next, disbanded(4)]) await record(store, entry);
  expect(await stateOf(store)).toEqual(stillAt(stage));

  await record(store, disbanded(2, NEXT_GROUP));

  expect(await stateOf(store)).toEqual(FINISHED);
});

it("因为解散才算做完的单，新组开组就回到「拆单」，又出现在没做完里", async () => {
  const store = openStore(tempDbFile());
  for (const entry of [happened(9, "group_started"), workerStarted(8, "wg-101-abc123", "m1:t_1"), disbanded(4)]) await record(store, entry);
  expect(await stateOf(store)).toEqual(FINISHED);

  await record(store, happened(2, "group_started", NEXT_GROUP));

  expect(await stateOf(store)).toEqual(stillAt("breakdown"));
});

const NameRowSchema = z.object({ name: z.string() });
const tablesOf = (db: DatabaseSync): string[] =>
  db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' ORDER BY name").all().map((row) => NameRowSchema.parse(row).name);

/** 建出 work_journal 的是清单里第几版。不写死号：号合入前才定。 */
function journalMigrationIndex(): number {
  const db = new DatabaseSync(":memory:");
  try {
    for (const [index] of SQLITE_MIGRATIONS.entries()) {
      runSqliteMigrations({ db, dbFile: ":memory:", backupsDir: "", migrations: SQLITE_MIGRATIONS.slice(0, index + 1) });
      if (tablesOf(db).includes("work_journal")) return index;
    }
    throw new Error("迁移清单里没有哪一版建出 work_journal 表");
  } finally {
    db.close();
  }
}

it("旧库升级：多出流水账的表、能记能查，原有的表和数据一行不变", async () => {
  const index = journalMigrationIndex();
  const dbFile = tempDbFile();
  const old = createSqliteStore({ ...filesOf(dbFile), migrations: SQLITE_MIGRATIONS.slice(0, index) });
  old.ensureMachineCode({ hcMachineId: "box-core-id", hcSession: "", hcName: "box", nowIso: hoursAgo(5) });
  old.close();
  const dump = (): Record<string, unknown[]> => {
    const db = new DatabaseSync(dbFile);
    try {
      return Object.fromEntries(tablesOf(db).map((table) => [table, db.prepare(`SELECT * FROM "${table}"`).all().map((row) => ({ ...row }))]));
    } finally {
      db.close();
    }
  };
  const before = dump();
  expect(before["machines"]).not.toEqual([]);
  expect(before).not.toHaveProperty("work_journal");

  const upgraded = createSqliteStore({ ...filesOf(dbFile), migrations: SQLITE_MIGRATIONS.slice(0, index + 1) });
  upgraded.close();

  expect(dump()).toEqual({ ...before, work_journal: [] });
  const store = openStore(dbFile);
  expect(await record(store, reported(1))).toMatchObject({ status: "recorded" });
  expect((await byIssue(store, 101)).entries).toHaveLength(1);
});
