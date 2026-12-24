// 验收测试：#1351「记一笔」。真 SQLite（临时文件），不起后台。口径见 #1351 的留言：
//   work-journal-write.ts 导出 recordEntry(store, entry)、retryPending(store)、onRecorded(store, listener)；
//   work-journal-read.ts 导出 listByIssue / listByTime / listOpen(store, filter)；
//   work-journal.part.ts 的服务 workJournalService：note / listByIssue / listByTime / listOpen(identity, input)，返回 WorkGroupResult。
// 这几份文件在运行时读取：没写时跑不过，但能过类型检查与 lint。
// 数据库写不进：另开一条连接，在 work_journal 上放一个一写就报错的触发器，去掉它就算恢复。
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inspect } from "node:util";
import { LOCAL_MACHINE_CODE, type Segment5BoardEvent } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createBoardEventBus } from "./event-bus.ts";

const PROJECT = "repo:0123456789abcdef";
const GROUP_A = "wg-101-abc123";
const GROUP_B = "wg-102-def456";
const MACHINE = "alice-nas.lan";
const SERVICE_PART = "./work-journal.part.ts";
const NOW = "2026-12-20T08:00:00.000Z";
const COMMIT = "a".repeat(40);
const OWNER = { kind: "owner" } as const;
const roleOf = (groupId: string, issueNumber: number): Readonly<Record<string, unknown>> =>
  ({ kind: "role", role: "worker", machineCode: LOCAL_MACHINE_CODE, projectId: PROJECT, workGroupId: `${LOCAL_MACHINE_CODE}:${groupId}`, issueNumber });
const ROLE_A = roleOf(GROUP_A, 101);

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Rig {
  readonly store: StoragePort;
  readonly dbFile: string;
}

function openRig(): Rig {
  const dir = mkdtempSync(join(tmpdir(), "orca-work-journal-"));
  const dbFile = join(dir, "board.sqlite");
  const store = createSqliteStore({ dbFile, backupsDir: "" });
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, dbFile };
}

const registerMachine = (store: StoragePort): string =>
  store.ensureMachineCode({ hcMachineId: "nas-core-id", hcSession: "", hcName: MACHINE, nowIso: NOW });

/** 库文件连同旁文件的全部字节里有没有这段字。 */
const dbContains = ({ dbFile }: Rig, text: string): boolean =>
  ["", "-wal", "-journal"].some((suffix) => existsSync(`${dbFile}${suffix}`) && readFileSync(`${dbFile}${suffix}`).includes(text));

function withRawDb({ dbFile }: Rig, sql: string): void {
  const db = new DatabaseSync(dbFile);
  try { db.exec(sql); } finally { db.close(); }
}
const breakWrites = (rig: Rig): void => {
  withRawDb(rig, "CREATE TRIGGER journal_broken BEFORE INSERT ON work_journal BEGIN SELECT RAISE(ABORT, 'disk is gone'); END");
};
const restoreWrites = (rig: Rig): void => { withRawDb(rig, "DROP TRIGGER journal_broken"); };

async function callExport(modulePath: string, name: string, args: readonly unknown[]): Promise<unknown> {
  const loaded: unknown = await import(modulePath);
  const fn: unknown = Reflect.get(Object(loaded), name);
  if (typeof fn !== "function") throw new Error(`${modulePath} 没有导出函数 ${name}`);
  const result: unknown = Reflect.apply(fn, undefined, args);
  return result;
}
const EntrySchema = z.looseObject({ kind: z.string(), id: z.string(), terminalId: z.string().nullable(), note: z.string().nullable() });
const RecordedSchema = z.object({ status: z.enum(["recorded", "duplicate", "pending"]), entry: EntrySchema.nullable() });
const ListedSchema = z.looseObject({ entries: z.array(EntrySchema), unrecordedCount: z.number() });
type Listed = z.infer<typeof ListedSchema>;

const record = async (store: StoragePort, entry: unknown): Promise<z.infer<typeof RecordedSchema>> =>
  RecordedSchema.parse(await callExport("./work-journal-write.ts", "recordEntry", [store, entry]));
const retry = (store: StoragePort): Promise<unknown> => callExport("./work-journal-write.ts", "retryPending", [store]);
const list = async (store: StoragePort, issue = 101): Promise<Listed> =>
  ListedSchema.parse(await callExport("./work-journal-read.ts", "listByIssue", [store, { projectId: PROJECT, issue }]));

/** 一笔往上报；`terminal` 按调用方手里的样子写，可以带机器名。 */
function reported(terminal = "m1:t_9", fields: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> {
  return {
    kind: "reported", id: `${GROUP_A}/${terminal}#1`, occurredAt: "2026-12-20T07:00:00.000Z", precision: "exact", source: "live", projectId: PROJECT,
    repo: "acme/widgets", groupId: GROUP_A, issue: 101, role: "worker", step: "implement", terminalId: terminal, agent: "claude",
    model: "claude-opus-5-6", prNumber: null, commit: null, note: "改完了", reportKind: "done", isLead: false, ...fields,
  };
}

const ResultSchema = z.union([
  z.object({ ok: z.literal(true), output: z.looseObject({}) }),
  z.looseObject({ ok: z.literal(false), code: z.string() }),
]);
/** 推送里只许有这几样，多一样就算带了内容。 */
const PushSchema = z.strictObject({ kind: z.literal("journal_changed"), seq: z.number(), serverTime: z.string(), projectId: z.string(), issue: z.number() });
const NotedSchema = z.object({ entry: EntrySchema, duplicate: z.boolean() });

/** 照后台的做法建出 workJournalService：两个组的花名册在假 herdr-core 里，存储和事件通道是真的。 */
async function openService(rig: Rig) {
  const core = new FakeWorkGroupCore("/srv/work");
  for (const [groupId, issueNumber, lead] of [[GROUP_A, 101, "m1:t1"], [GROUP_B, 102, "m1:t2"]] as const) {
    await core.addTerminal(lead);
    core.writeDocDirect(`owg-${groupId}`, {
      groupId, projectId: PROJECT, issueNumber, issueQueue: [], completedIssues: [], leadTerminalId: lead,
      configVersion: "0".repeat(64), createdAt: NOW, members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
    });
  }
  const logs: unknown[] = [];
  const log = (event: string, fields?: unknown): void => { logs.push([event, fields]); };
  const now = (): Date => new Date(NOW);
  const eventBus = createBoardEventBus({ store: rig.store, retentionMaxEvents: 100, retentionMaxHours: 24, now });
  const deps = {
    store: rig.store, eventBus, now, herdrClient: core.client, herdrDispatch: core.dispatch, config: { paths: { dbFile: rig.dbFile } },
    logger: { debug: log, info: log, warn: log, error: log }, boardService: { listMachineStates: () => [], getLocalCoreId: () => null },
  };
  const loaded: unknown = await import(SERVICE_PART);
  const part: unknown = Reflect.get(Object(loaded), "part");
  expect(Reflect.get(Object(part), "name")).toBe("workJournalService");
  const create: unknown = Reflect.get(Object(part), "create");
  if (typeof create !== "function") throw new Error("work-journal.part.ts 的 part 没有 create");
  const instance: unknown = await Reflect.apply(create, part, [deps]);
  const step = async (name: "start" | "close"): Promise<void> => {
    const fn: unknown = Reflect.get(Object(instance), name);
    if (typeof fn === "function") await Reflect.apply(fn, instance, []);
  };
  await step("start");
  cleanups.push(() => step("close"));
  const service: unknown = Reflect.get(Object(instance), "service");
  const call = async (name: "note" | "listByIssue" | "listByTime" | "listOpen", identity: unknown, input: unknown) => {
    const method: unknown = Reflect.get(Object(service), name);
    if (typeof method !== "function") throw new Error(`workJournalService 没有 ${name}`);
    return ResultSchema.parse(await Reflect.apply(method, service, [identity, input]));
  };
  const output = async (...args: Parameters<typeof call>): Promise<unknown> => {
    const result = await call(...args);
    return result.ok ? result.output : result;
  };
  return { call, output, eventBus, logs };
}

const note = (fields: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> =>
  ({ kind: "mistake", issue: 101, note: "忘了跑类型检查", requestId: randomUUID(), ...fields });

it("记一笔照调用方给的编号和发生时间存；同一编号送两次只有一笔，返回原来那笔", async () => {
  const { store } = openRig();
  expect(await record(store, reported())).toMatchObject({ status: "recorded", entry: reported() });
  expect(await record(store, reported("m1:t_9", { note: "又送一次" }))).toMatchObject({ status: "duplicate", entry: { note: "改完了" } });
  expect(await list(store)).toMatchObject({ entries: [reported()], unrecordedCount: 0 });
});

it("远端终端存成 m2:t_9：编号和终端一起换，除了原有的机器登记表，库里搜不到真实机器名", async () => {
  const rig = openRig();
  registerMachine(rig.store);
  const remote = `${MACHINE}/t_9`;
  await record(rig.store, reported(remote));
  await record(rig.store, reported(remote, { kind: "handed_over", id: `${GROUP_A}/${remote}#1/handed_over`, reportKind: null }));

  const { entries } = await list(rig.store);

  expect(entries.map((entry) => [entry.kind, entry.id, entry.terminalId])).toEqual(expect.arrayContaining([
    ["reported", `${GROUP_A}/m2:t_9#1`, "m2:t_9"], ["handed_over", `${GROUP_A}/m2:t_9#1/handed_over`, "m2:t_9"],
  ]));
  const db = new DatabaseSync(rig.dbFile);
  const rows = JSON.stringify(db.prepare("SELECT * FROM work_journal").all());
  db.close();
  expect(rows).toContain("m2:t_9");
  expect(rows).not.toContain(MACHINE);
  expect(dbContains(rig, remote)).toBe(false);
});

it("机器在登记表里查不到：不抛错也进不了库，查询写明有 1 笔没记上；登记表恢复后补上，只有一笔", async () => {
  const rig = openRig();
  const entry = reported(`${MACHINE}/t_9`);
  expect(await record(rig.store, entry)).toEqual({ status: "pending", entry: null });
  expect(await list(rig.store)).toMatchObject({ entries: [], unrecordedCount: 1 });
  expect(await retry(rig.store), "还没恢复，补不上").toBe(0);
  expect(dbContains(rig, MACHINE)).toBe(false);

  registerMachine(rig.store);
  expect(await retry(rig.store)).toBe(1);
  expect(await retry(rig.store)).toBe(0);
  expect(await record(rig.store, entry)).toMatchObject({ status: "duplicate" });
  expect(await list(rig.store)).toMatchObject({ entries: [{ id: `${GROUP_A}/m2:t_9#1`, occurredAt: entry["occurredAt"] }], unrecordedCount: 0 });
});

it("本机终端不带机器名写成 t_9：按本机补成 m1:t_9 记下（编号里的也一样），不留成记不上的一笔", async () => {
  const { store } = openRig();
  const others = [{ kind: "role_started", id: "t_9@1798000000000", reportKind: null }, { kind: "lead_relaunched", id: "t_8->t_9", reportKind: null }];
  for (const fields of [{}, ...others]) expect(await record(store, reported("t_9", fields))).toMatchObject({ status: "recorded", entry: { terminalId: "m1:t_9" } });
  expect((await list(store)).entries.map((entry) => entry.id).sort()).toEqual(["m1:t_8->m1:t_9", "m1:t_9@1798000000000", `${GROUP_A}/m1:t_9#1`]);
});

it("任何类型的编号带「机器名/终端」都不收，终端那一栏是干净的也一样", async () => {
  const rig = openRig();
  const kinds = [
    "group_started", "role_started", "role_ended", "lead_relaunched", "reported", "report_label_only", "handed_over", "review_passed",
    "review_rejected", "judge_passed", "judge_rejected", "merge_requested", "merge_ejected", "merge_timed_out", "merged", "pr_closed",
    "issue_switched", "rework_reason", "mistake", "group_disbanded",
  ];
  for (const kind of kinds) {
    for (const id of [`${MACHINE}/t_9`, `${GROUP_A}/${MACHINE}/t_9#1`]) {
      expect({ kind, id, ...(await record(rig.store, reported("m1:t_9", { kind, id }))) }).toEqual({ kind, id, status: "pending", entry: null });
    }
  }
  expect((await list(rig.store)).entries).toEqual([]);
  expect(dbContains(rig, MACHINE)).toBe(false);
});

it("数据库写不进：内部调用方照常往下走，几笔没记上跟着存储走；恢复后补上，发生时间不变", async () => {
  const rig = openRig();
  await record(rig.store, reported("m1:t_1"));
  breakWrites(rig);
  expect(await record(rig.store, reported())).toEqual({ status: "pending", entry: null });
  expect((await list(rig.store)).unrecordedCount).toBe(1);
  for (const [name, filter] of [["listByTime", { from: "2026-12-19T00:00:00.000Z", to: NOW }], ["listOpen", {}]] as const) {
    expect(await callExport("./work-journal-read.ts", name, [rig.store, filter]), name).toMatchObject({ unrecordedCount: 1 });
  }
  expect((await list(openRig().store)).unrecordedCount, "另一个存储不受影响").toBe(0);

  restoreWrites(rig);
  expect(await retry(rig.store)).toBe(1);
  const after = await list(rig.store);
  expect(after.unrecordedCount).toBe(0);
  expect(after.entries).toHaveLength(2);
  expect(after.entries).toContainEqual(expect.objectContaining(reported()));
});

it("说明里的家目录存下时已清洗，/work-groups/… 这种接口路径照收不改", async () => {
  const rig = openRig();
  const text = "/Users/alice/work/a.ts 写错了，**/home/bob/b.ts 也是。**调 /work-groups/wg-101-abc123/report 报 400";
  const { entry } = await record(rig.store, reported("m1:t_9", { note: text }));
  expect(entry?.note).toBe("~/work/a.ts 写错了，**~/b.ts 也是。**调 /work-groups/wg-101-abc123/report 报 400");
  expect([dbContains(rig, "alice"), dbContains(rig, "/home/bob")]).toEqual([false, false]);
});

it("真写进去才通知，补上的也通知；重复的、没写进去的不通知", async () => {
  const rig = openRig();
  const listener = vi.fn();
  await callExport("./work-journal-write.ts", "onRecorded", [rig.store, listener]);
  await record(rig.store, reported());
  await record(rig.store, reported());
  expect(listener).toHaveBeenCalledTimes(1);
  await record(rig.store, reported(`${MACHINE}/t_9`));
  expect(listener).toHaveBeenCalledTimes(1);
  registerMachine(rig.store);
  await retry(rig.store);
  expect(listener).toHaveBeenCalledTimes(2);
});

it("AI 用命令记：时间、角色、来源由后台写；一样的话记两次是两笔，同一次重发是一笔；并发 50 笔一笔不少", async () => {
  const { output } = await openService(openRig());
  const first = note();
  const recorded = NotedSchema.parse(await output("note", ROLE_A, first));
  expect(recorded).toMatchObject({
    duplicate: false,
    entry: { kind: "mistake", occurredAt: NOW, precision: "exact", source: "ai", projectId: PROJECT, groupId: GROUP_A, issue: 101, role: "worker" },
  });
  expect(await output("note", ROLE_A, first)).toEqual({ entry: recorded.entry, duplicate: true });

  const replies = await Promise.all(Array.from({ length: 50 }, () => output("note", ROLE_A, note())));

  expect(replies.map((reply) => NotedSchema.parse(reply).duplicate)).toEqual(Array.from({ length: 50 }, () => false));
  expect(ListedSchema.parse(await output("listByIssue", ROLE_A, { projectId: PROJECT, issue: 101 })).entries).toHaveLength(51);
});

it("补记的结论：同一个审查终端、提交、结论，换了请求编号也只有一笔；没写终端的按请求编号分开", async () => {
  const { output } = await openService(openRig());
  const duplicateOf = async (fields: Readonly<Record<string, unknown>>): Promise<boolean> =>
    NotedSchema.parse(await output("note", ROLE_A, note({ kind: "review_rejected", ...fields }))).duplicate;
  const same = { reviewTerminalId: "m1:t_5", commit: COMMIT };
  expect([await duplicateOf(same), await duplicateOf(same), await duplicateOf({ ...same, kind: "review_passed" })]).toEqual([false, true, false]);
  expect([await duplicateOf({ commit: "none" }), await duplicateOf({ commit: "none" })]).toEqual([false, false]);
});

it("只能记本组、查本组：甲组的 AI 记乙组、查乙组都被拒，不写组也看不到乙组的；交办人能查全部，记的时候要写明组", async () => {
  const { output, call } = await openService(openRig());
  const time = { from: "2026-12-19T00:00:00.000Z", to: "2026-12-21T00:00:00.000Z" };
  const issue = { projectId: PROJECT, issue: 101 };
  await output("note", ROLE_A, note({ note: "甲组记的" }));
  await output("note", roleOf(GROUP_B, 102), note({ note: "乙组记的" }));

  for (const [name, input] of [["note", note()], ["listByIssue", issue], ["listByTime", time], ["listOpen", {}]] as const) {
    expect(await call(name, ROLE_A, { ...input, groupId: GROUP_B }), name).toMatchObject({ ok: false, code: "FORBIDDEN" });
  }
  const notesSeen = async (identity: unknown, name: "listByIssue" | "listByTime", input: unknown): Promise<unknown[]> =>
    ListedSchema.parse(await output(name, identity, input)).entries.map((entry) => entry.note).sort();
  expect(await notesSeen(ROLE_A, "listByIssue", issue)).toEqual(["甲组记的"]);
  expect(await notesSeen(ROLE_A, "listByTime", time)).toEqual(["甲组记的"]);
  expect(await notesSeen(OWNER, "listByIssue", issue)).toEqual(["乙组记的", "甲组记的"].sort());
  expect(await notesSeen(OWNER, "listByTime", { ...time, groupId: GROUP_B })).toEqual(["乙组记的"]);

  expect(await call("note", OWNER, note())).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  expect(await output("note", OWNER, note({ groupId: GROUP_B, issue: 102 }))).toMatchObject({ entry: { groupId: GROUP_B, projectId: PROJECT } });
});

it("数据库写不进时，AI 用命令记的当场报错；恢复后拿同一个请求编号重发，只有一笔", async () => {
  const rig = openRig();
  const { call, output } = await openService(rig);
  const input = note();
  breakWrites(rig);
  expect(await call("note", ROLE_A, input)).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
  restoreWrites(rig);
  await output("note", ROLE_A, input);
  expect(await output("listByIssue", ROLE_A, { projectId: PROJECT, issue: 101 })).toMatchObject({ entries: [{ note: input["note"] }], unrecordedCount: 0 });
});

it("没写进去的由后台自己定时补上，不用谁来催；日志里搜不到机器名", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  cleanups.push(() => { vi.useRealTimers(); });
  const rig = openRig();
  const { logs } = await openService(rig);
  await record(rig.store, reported(`${MACHINE}/t_9`));
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(await list(rig.store)).toMatchObject({ entries: [], unrecordedCount: 1 });
  expect(inspect(logs, { depth: 8 })).not.toContain(MACHINE);

  registerMachine(rig.store);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(await list(rig.store)).toMatchObject({ entries: [{ terminalId: "m2:t_9" }], unrecordedCount: 0 });
});

it("记了新的一笔，看板事件流多一条「哪个项目、哪张单变了」，不带说明原文；重复的不推", async () => {
  const rig = openRig();
  const { output, eventBus } = await openService(rig);
  const stream = eventBus.subscribe(undefined, { getSnapshotProjects: () => [], getLiveAgents: () => [] });
  await stream.next();
  const input = note({ note: "只有自己人看的原文" });
  await output("note", ROLE_A, input);
  await output("note", ROLE_A, input);
  await record(rig.store, reported("m1:t_9", { issue: 102 }));
  eventBus.closeAllSubscribers();

  const events: Segment5BoardEvent[] = [];
  for await (const event of stream) events.push(event);

  const pushed = events.map((event) => PushSchema.parse(event));
  expect(pushed.map((event) => [event.projectId, event.issue])).toEqual([[PROJECT, 101], [PROJECT, 102]]);
});
