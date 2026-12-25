// 按单锁配置存在哪、什么时候收（ADR 0033 第 6 节）：每组一份 `owp-<组号>`，记账和用到的配置都在里面，组和组之间不共用。
import { WorkGroupRosterDocSchema, workGroupRosterDocName, workGroupTicketTablesDocName, type Identity, type WorkGroupDocGroupId } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { OWNER } from "../testing/work-group-memory-service-test-fixture.ts";
import {
  buildSwitchToml,
  closeVendorSwitchHarnesses,
  startVendorSwitchHarness,
  type VendorSwitchHarness,
} from "./work-group-same-vendor-switch-test-fixture.ts";

afterEach(closeVendorSwitchHarnesses);

const ColumnsSchema = z.record(z.string(), z.unknown());
const BookSchema = z.looseObject({ tickets: z.record(z.string(), z.string()) });

const REVIEW = { role: "reviewer", workflowNode: "review" } as const;
const OLD_MODEL = "gemini-helium-high";
const NEW_MODEL = "gemini-helium-low";

function tomlFor(workerModel: string, switchOn: boolean): string {
  const mustDiffer = switchOn ? ["worker"] : [];
  return buildSwitchToml({
    workerModel,
    reviewerProgram: "agy",
    reviewerModel: "gemini-4-neon-high",
    reviewerMustDiffer: mustDiffer,
    verifierProgram: "agy",
    verifierModel: "gemini-4-neon-high",
    verifierMustDiffer: mustDiffer,
  });
}

const START = tomlFor(OLD_MODEL, true);
const SECOND = tomlFor(NEW_MODEL, false);
const THIRD = tomlFor("gemini-4-carbon-high", true);

const book = (harness: VendorSwitchHarness, groupId: WorkGroupDocGroupId): unknown =>
  harness.core.readDoc(workGroupTicketTablesDocName(groupId)).value;
const bookSize = (harness: VendorSwitchHarness, groupId: WorkGroupDocGroupId): number =>
  JSON.stringify(book(harness, groupId)).length;
const keptDocNames = (harness: VendorSwitchHarness): readonly string[] =>
  [...harness.core.docs].filter(([, entry]) => entry.value !== null).map(([name]) => name).sort();

async function startWorker(harness: VendorSwitchHarness, groupId: string, ticket: number): Promise<string | undefined> {
  const res = await harness.spawnHttp(groupId, { role: "worker", ticket });
  expect(res.status, res.text).toBe(200);
  return harness.latestMember(groupId, "worker")?.model;
}

async function startSecondGroup(harness: VendorSwitchHarness, beside: WorkGroupDocGroupId): Promise<WorkGroupDocGroupId> {
  await harness.core.addTerminal("m1:t90");
  const { projectId } = harness.roster(beside);
  const started = await harness.service.startWorkGroup(OWNER, { projectId, issueNumber: 201, leadTerminalId: "m1:t90", issueQueue: [201, 202] });
  if (!started.ok) throw new Error(JSON.stringify(started));
  return started.output.groupId;
}

async function liveWorkers(harness: VendorSwitchHarness): Promise<number> {
  const { terminals } = await harness.core.client.listTerminals(false);
  return terminals.filter((entry) => entry.labels["orca.role"] === "worker").length;
}

/** 下一次写 `docName` 时出错一次。 */
function failNextWrite(harness: VendorSwitchHarness, docName: string): void {
  harness.wiring.spawn.beforeDocSet = (name) => {
    if (name !== docName) return;
    harness.wiring.spawn.beforeDocSet = null;
    throw new Error("doc.set failed: disk full");
  };
}

/** 记账那一栏留着，别的栏（存配置的）全清空。 */
function dropStoredTables(harness: VendorSwitchHarness, groupId: WorkGroupDocGroupId): void {
  const emptied = Object.entries(ColumnsSchema.parse(book(harness, groupId))).map(([key, column]) =>
    [key, key === "tickets" ? column : Array.isArray(column) ? [] : {}] as const);
  harness.core.writeDocDirect(workGroupTicketTablesDocName(groupId), Object.fromEntries(emptied));
}

describe("按单锁的配置存在本组自己的文档里", () => {
  it("中途开工的单，之后配置再改一次，照它开工时那份；花名册里起组那版一直不动", async () => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const groupId = await harness.startGroup(101, [101, 102, 103]);
    const before = harness.roster(groupId);

    await harness.setLiveToml(SECOND);
    expect(await startWorker(harness, groupId, 102)).toBe(NEW_MODEL);

    await harness.setLiveToml(THIRD);
    expect(await startWorker(harness, groupId, 101)).toBe(OLD_MODEL);
    const review = await harness.spawnHttp(groupId, { ...REVIEW, ticket: 102 });
    expect(review.status, review.text).toBe(200);
    expect(await startWorker(harness, groupId, 102)).toBe(NEW_MODEL);
    const after = harness.roster(groupId);
    expect({ version: after.configVersion, tables: after.pinnedTables }).toEqual({ version: before.configVersion, tables: before.pinnedTables });
  });

  it("单号和配置一次写进本组那一份，不另开文档", async () => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const groupId = await harness.startGroup(101, [101, 102]);
    await startWorker(harness, groupId, 101);
    const names = keptDocNames(harness);
    const writes = harness.core.setDocCount(workGroupTicketTablesDocName(groupId));

    await harness.setLiveToml(SECOND);
    await startWorker(harness, groupId, 102);
    expect(keptDocNames(harness)).toEqual(names);
    expect(harness.core.setDocCount(workGroupTicketTablesDocName(groupId)) - writes).toBe(1);
  });

  it("同一版配置只存一份；跟起组那版相同的只记单号，不另存", async () => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const groupId = await harness.startGroup(101, [101, 102, 103, 104]);
    await startWorker(harness, groupId, 102);
    expect(JSON.stringify(book(harness, groupId))).not.toContain("gemini-");

    await harness.setLiveToml(SECOND);
    await startWorker(harness, groupId, 103);
    const withOne = bookSize(harness, groupId);
    expect(JSON.stringify(book(harness, groupId))).toContain(NEW_MODEL);
    await startWorker(harness, groupId, 104);
    // 多记一张单只多出单号和版本号（64 位），多存一份配置要多出几千字。
    expect(bookSize(harness, groupId) - withOne).toBeLessThan(200);
  });

  it("两张单同时起第一个角色：两张都记上，之后配置再改，都照开工时那份", async () => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const groupId = await harness.startGroup(101, [101, 102, 103]);
    await harness.setLiveToml(SECOND);
    const both = await Promise.all([102, 103].map((ticket) => harness.spawnHttp(groupId, { role: "worker", ticket })));
    expect(both.map((res) => res.status), both.map((res) => res.text).join("\n")).toEqual([200, 200]);

    await harness.setLiveToml(THIRD);
    for (const ticket of [102, 103]) expect(await startWorker(harness, groupId, ticket)).toBe(NEW_MODEL);
  });

  it("记账时被别人抢先写了一笔：重来一遍，两笔都在", async () => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const groupId = await harness.startGroup(101, [101, 102, 103]);
    const { configVersion } = harness.roster(groupId);
    await harness.setLiveToml(SECOND);
    harness.core.injectConcurrentWrite(workGroupTicketTablesDocName(groupId), ({ value }) => {
      const current = BookSchema.parse(value);
      return { ...current, tickets: { ...current.tickets, "103": configVersion } };
    });
    expect(await startWorker(harness, groupId, 102)).toBe(NEW_MODEL);

    await harness.setLiveToml(THIRD);
    expect(await startWorker(harness, groupId, 102)).toBe(NEW_MODEL);
    expect(await startWorker(harness, groupId, 103)).toBe(OLD_MODEL);
  });

  it.each(["终端没起来", "花名册没写成"] as const)("起角色没成功的不记账（%s）：改了配置再起，用新的", async (why) => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const groupId = await harness.startGroup(101, [101, 102]);
    const booked = book(harness, groupId);
    if (why === "终端没起来") harness.wiring.spawn.failRuns = true;
    else failNextWrite(harness, workGroupRosterDocName(groupId));
    const failed = await harness.spawnHttp(groupId, { role: "worker", ticket: 102 });
    expect(failed.status, failed.text).toBe(503);
    expect(book(harness, groupId)).toEqual(booked);
    harness.wiring.spawn.failRuns = false;

    await harness.setLiveToml(SECOND);
    expect(await startWorker(harness, groupId, 102)).toBe(NEW_MODEL);
  });

  it("人起来了、记账没写成：人收掉、花名册不留、报没起成；照原样重试就起得来，只有一个人", async () => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const groupId = await harness.startGroup(101, [101, 102]);
    harness.core.herdrRules = true;
    await harness.setLiveToml(SECOND);
    const booked = book(harness, groupId);
    failNextWrite(harness, workGroupTicketTablesDocName(groupId));

    const body = { role: "worker", ticket: 102, name: "worker-102" };
    const failed = await harness.spawnHttp(groupId, body);
    expect(failed.status, failed.text).toBe(503);
    expect({ live: await liveWorkers(harness), members: harness.roster(groupId).members, book: book(harness, groupId) }).toEqual({ live: 0, members: [], book: booked });

    const retried = await harness.spawnHttp(groupId, body);
    expect(retried.status, retried.text).toBe(200);
    expect(await liveWorkers(harness)).toBe(1);
  });

  it("记着的那版配置在本组里找不到：起角色直接报错，不悄悄用当前配置", async () => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const groupId = await harness.startGroup(101, [101, 102]);
    await harness.setLiveToml(SECOND);
    await startWorker(harness, groupId, 102);
    dropStoredTables(harness, groupId);

    const refused = await harness.spawnHttp(groupId, { role: "worker", ticket: 102 });
    expect(refused.status, refused.text).toBe(503);
    expect(await liveWorkers(harness)).toBe(1);
    expect(await startWorker(harness, groupId, 101), "别的单照旧").toBe(OLD_MODEL);
  });

  it("升级前起的组没有这份文档：手上那张和已开工的照起组那版，没开工的用新的，之后都锁住", async () => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const groupId = await harness.startGroup(101, [101, 102, 103]);
    await startWorker(harness, groupId, 102);
    harness.core.writeDocDirect(workGroupTicketTablesDocName(groupId), null);

    await harness.setLiveToml(SECOND);
    expect(await startWorker(harness, groupId, 102)).toBe(OLD_MODEL);
    expect(await startWorker(harness, groupId, 103)).toBe(NEW_MODEL);
    await harness.setLiveToml(THIRD);
    expect(await startWorker(harness, groupId, 101)).toBe(OLD_MODEL);
    expect(await startWorker(harness, groupId, 102)).toBe(OLD_MODEL);
    expect(await startWorker(harness, groupId, 103)).toBe(NEW_MODEL);
  });

  // 不建工作目录的角色只登记临时目录，那条被巡检收走以后，单号只剩终端上的标签。
  it.each(["还在跑", "已经退出"] as const)("升级前起的组，只跑过不建工作目录的角色（%s）、临时目录的登记已收走：那张单仍算开过工", async (state) => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const groupId = await harness.startGroup(101, [101, 102, 103]);
    await startWorker(harness, groupId, 102);
    const address = harness.latestMember(groupId, "worker")?.address ?? "";
    if (state === "已经退出") await harness.core.finish(`m1:${address}`);
    harness.core.writeDocDirect(workGroupRosterDocName(groupId), { ...harness.roster(groupId), pendingCleanupDirs: [] });
    harness.core.writeDocDirect(workGroupTicketTablesDocName(groupId), null);

    await harness.setLiveToml(SECOND);
    // 先起别的单：第一次建这份文档时就得把 102 一起补上，刚起来的 103 不能也算成以前开过工的。
    expect(await startWorker(harness, groupId, 103)).toBe(NEW_MODEL);
    await harness.setLiveToml(THIRD);
    expect(await startWorker(harness, groupId, 102)).toBe(OLD_MODEL);
    expect(await startWorker(harness, groupId, 103)).toBe(NEW_MODEL);
  });

  // 花名册里带单号的每一栏各来一遍：单号只留在那一处，也得认出开过工。
  it.each([
    { where: "做完的单", trace: { completedIssues: [102] } },
    { where: "工作目录", trace: { worktrees: [{ machineCode: "m1", branch: "feat/a", issueNumber: 102 }] } },
    { where: "临时目录", trace: { scratchDirs: [{ machineCode: "m1", path: "/work/scratch", issueNumber: 102 }] } },
    { where: "待清目录", trace: { pendingCleanupDirs: [{ machineCode: "m1", dirPath: "/work/staged", issueNumber: 102 }] } },
    { where: "隔离会话", trace: { isolatedSessions: [{ machineCode: "m1", sessionName: "iso-a", issueNumber: 102 }] } },
    { where: "关掉的人", trace: { members: [{
      terminalId: "m1:t70", address: "t70", role: "worker", deliveredReportSeq: 0,
      closed: { closedAt: "2026-12-25T00:00:00.000Z", issueNumber: 102, cwd: "/work", launchArgs: [], aiProgram: null, model: null, effort: null, sessionId: null },
    }] } },
  ])("升级前起的组，单号只留在花名册的「$where」里：那张单仍算开过工", async ({ trace }) => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const groupId = await harness.startGroup(101, [101, 102]);
    harness.core.writeDocDirect(workGroupRosterDocName(groupId), WorkGroupRosterDocSchema.parse({ ...harness.roster(groupId), ...trace }));
    harness.core.writeDocDirect(workGroupTicketTablesDocName(groupId), null);
    await harness.setLiveToml(SECOND);
    expect(await startWorker(harness, groupId, 102)).toBe(OLD_MODEL);
  });

  it.each([["本组", OLD_MODEL], ["别的组", NEW_MODEL]] as const)("升级前起的组，单号只留在%s的终端标签上：只认本组的", async (whose, expected) => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const groupId = await harness.startGroup(101, [101, 102]);
    await harness.core.addTerminal("m1:t91", { group: whose === "本组" ? groupId : "wg-900-other", "orca.role": "worker", "orca.ticket": "102" });
    harness.core.writeDocDirect(workGroupTicketTablesDocName(groupId), null);
    await harness.setLiveToml(SECOND);
    expect(await startWorker(harness, groupId, 102)).toBe(expected);
  });

  it("解散时存过的配置一起删干净，用同一版配置的别的组不受影响", async () => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const first = await harness.startGroup(101, [101, 102]);
    const second = await startSecondGroup(harness, first);
    await harness.setLiveToml(SECOND);
    await startWorker(harness, second, 202);
    const names = keptDocNames(harness);
    await startWorker(harness, first, 102);

    expect((await harness.service.disbandWorkGroup(OWNER, { groupId: first, force: true })).ok).toBe(true);
    expect(keptDocNames(harness)).toEqual(names.filter((name) => !name.includes(first)));
    await harness.setLiveToml(THIRD);
    expect(await startWorker(harness, second, 202)).toBe(NEW_MODEL);
  });

  // 解散谁能做，看起组那版的角色表，不看按单记账：文档坏了，负责人自己也收得了场。
  it.each([
    ["交办人", "记着的配置找不到了"], ["交办人", "文档读不懂了"], ["本组负责人", "记着的配置找不到了"], ["本组负责人", "文档读不懂了"],
  ] as const)("%s解散时，手上那张%s：照样解散得掉，不留文档", async (who, broken) => {
    const harness = await startVendorSwitchHarness({ toml: START });
    const groupId = await harness.startGroup(101, [101, 102]);
    await harness.setLiveToml(SECOND);
    await startWorker(harness, groupId, 102);
    await harness.reportDone(groupId, 1, 101);
    const { issueNumber, projectId } = harness.roster(groupId);
    expect(issueNumber).toBe(102);
    if (broken === "文档读不懂了") harness.core.writeDocDirect(workGroupTicketTablesDocName(groupId), { tickets: "broken" });
    else dropStoredTables(harness, groupId);

    const caller: Identity = who === "交办人"
      ? OWNER
      : { kind: "role", role: "lead", machineCode: "m1", projectId, workGroupId: `m1:${groupId}`, issueNumber };
    const res = await harness.service.disbandWorkGroup(caller, { groupId, force: true });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(keptDocNames(harness).filter((name) => name.includes(groupId))).toEqual([]);
  });
});
