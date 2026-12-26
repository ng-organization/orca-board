// 工作组接口层：每个接口从 HTTP 走得通，出错时给对状态码，谁能对哪个组做什么。业务规则本身由 service/ 下各自的测试守。
import { LOCAL_MACHINE_CODE, ProjectIdSchema, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { mountMemoryApp } from "../testing/work-group-memory-app-test-fixture.ts";
import {
  ISSUE, LEAD, PROJECT, closeMemoryWorkGroups, doneReport, joinGroup, memoryCore, startMemoryWorkGroups,
} from "../testing/work-group-memory-service-test-fixture.ts";
import { createQueueHarness, expectLeadOn, leadLabels, queueState, sideEffects } from "../testing/work-group-queue-test-fixture.ts";
import { runCleanups } from "../testing/work-group-server-test-fixture.ts";

afterEach(async () => {
  await closeMemoryWorkGroups();
  await runCleanups();
});

const OTHER_PROJECT = ProjectIdSchema.parse("repo:abcdef0123456789");
const MEMBER = "m2:t5";
const REMOTE_APP = "resource:box2-core-id:gemini_app";

interface Step {
  readonly what: string;
  readonly status: number;
}

function bodyOf(reply: { readonly text: string }): unknown {
  return parseJson(reply.text, z.unknown());
}

/** 依次发请求并记下状态码；哪一步不对都不耽误后面的，最后拿 got 和 want 一次比完。 */
function recorder() {
  const got: Step[] = [];
  const want: Step[] = [];
  const step = async (what: string, status: number, reply: Promise<{ readonly status: number }>): Promise<void> => {
    want.push({ what, status });
    got.push({ what, status: (await reply).status });
  };
  return { step, got, want };
}

it("起组、汇报、查、列、等、解散都能从 HTTP 走通", async () => {
  const core = await memoryCore();
  const wg = await startMemoryWorkGroups(core);
  const app = mountMemoryApp(wg);
  const started = await app.send("POST", "/work-groups", { projectId: PROJECT, issueNumber: ISSUE, leadTerminalId: LEAD });
  const { groupId } = parseJson(started.text, z.looseObject({ groupId: z.string() }));
  expect.soft(bodyOf(started)).toMatchObject({ groupId, configVersion: wg.orchestration.version });
  await joinGroup(core, MEMBER, groupId);
  const at = `/work-groups/${groupId}`;

  const reported = await app.send("POST", `${at}/report`, { from: MEMBER, seq: 1, report: doneReport("5") });
  expect.soft(reported.status, reported.text).toBe(200);
  expect.soft(bodyOf(reported)).toEqual({ groupId, seq: 1, deliveredReportSeq: 1, deduplicated: false, entryId: "box2/t5#1" });
  expect.soft(bodyOf(await app.send("GET", at))).toMatchObject({
    workGroup: { groupId, configVersion: wg.orchestration.version }, inbox: [{ seq: 1, summary: "done 5" }],
  });
  expect.soft(bodyOf(await app.send("GET", "/work-groups"))).toMatchObject({ workGroups: [{ groupId }] });
  expect.soft(bodyOf(await app.send("POST", `${at}/wait`, { timeoutSeconds: 2 }))).toMatchObject({ groupId, ended: true, unreadCount: 1 });
  expect.soft((await app.send("POST", `${at}/disband`, {})).status).toBe(200);
  expect.soft(core.readDoc(`owg-${groupId}`).value).toBeNull();
});

it("占名额、列名额、放名额都能从 HTTP 走通：离线占着的标出来，不带 force 回 400，带 force 才放", async () => {
  const core = await memoryCore(MEMBER);
  const app = mountMemoryApp(await startMemoryWorkGroups(core));
  const slot = { scope: REMOTE_APP, holder: MEMBER };
  expect.soft((await app.send("POST", "/slots/acquire", slot)).status).toBe(200);
  await core.setRemoteState("needs_login");
  expect.soft(bodyOf(await app.send("GET", "/slots"))).toEqual({
    slots: [{ scope: REMOTE_APP, limit: 1, holders: [{ holder: MEMBER, offlineOccupied: true }], queue: [] }],
  });
  expect.soft((await app.send("POST", "/slots/release", slot)).status, "离线占着，不带 force 放不掉").toBe(400);
  expect.soft((await app.send("POST", "/slots/release", { ...slot, force: true })).status).toBe(200);
});

it("文档一直写不进去时，汇报和占名额都回 503 BACKEND_UNAVAILABLE", async () => {
  const core = await memoryCore();
  const app = mountMemoryApp(await startMemoryWorkGroups(core));
  const groupId = await app.startGroup();
  await joinGroup(core, MEMBER, groupId);
  core.conflictForever(`owg-${groupId}`);
  core.conflictForever("orca-slots");
  const report = await app.send("POST", `/work-groups/${groupId}/report`, { from: MEMBER, seq: 1, report: doneReport("1") });
  const acquire = await app.send("POST", "/slots/acquire", { scope: REMOTE_APP, holder: MEMBER });
  for (const [what, res] of [["汇报", report], ["占名额", acquire]] as const) {
    expect.soft(res.status, what).toBe(503);
    expect.soft(res.text, what).toContain("BACKEND_UNAVAILABLE");
  }
});

it("起组的负责人终端必须存在，在主控机或连着的开发设备上都行；角色只能在自己的项目里起组，只看得见、管得了自己的组；汇报人必须是组里的", async () => {
  const core = await memoryCore("m1:t2", "m2:t9", "m1:t88");
  const wg = await startMemoryWorkGroups(core);
  const app = mountMemoryApp(wg);
  const gA = await app.startGroup(805011, LEAD);
  const gB = await app.startGroup(805012, "m1:t2");
  await joinGroup(core, "m2:t5", gA);
  await joinGroup(core, "m2:t6", gB);
  const workerA = app.roleToken("worker", gA);
  const leadA = app.roleToken("lead", gA);
  const liaison = wg.authService.issueCredential({
    kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE, projectId: PROJECT, workGroupId: null, issueNumber: null,
  }).token;
  const { step, got, want } = recorder();
  const start = (projectId: string, leadTerminalId: string, token?: string) =>
    app.send("POST", "/work-groups", { projectId, issueNumber: 805013, leadTerminalId }, token);
  const report = (groupId: string, from: string, token?: string) =>
    app.send("POST", `/work-groups/${groupId}/report`, { from, seq: 1, report: doneReport("5") }, token);

  await step("负责人终端不存在", 400, start(PROJECT, "m1:missing"));
  await step("负责人终端在连着的开发设备上", 200, start(PROJECT, "m2:t9"));
  await step("worker 起组", 403, start(PROJECT, LEAD, workerA));
  await step("liaison 在别的项目起组", 403, start(OTHER_PROJECT, LEAD, liaison));
  await step("lead 在别的项目起组", 403, start(OTHER_PROJECT, LEAD, leadA));
  await step("liaison 在本项目起组", 200, start(PROJECT, LEAD, liaison));

  const own = await app.send("GET", "/work-groups", undefined, workerA);
  expect.soft(parseJson(own.text, z.object({ workGroups: z.array(z.looseObject({ groupId: z.string() })) })).workGroups.map((g) => g.groupId)).toEqual([gA]);
  await step("查别的组", 403, app.send("GET", `/work-groups/${gB}`, undefined, workerA));
  await step("等别的组", 403, app.send("POST", `/work-groups/${gB}/wait`, { timeoutSeconds: 1 }, workerA));
  await step("替别的组汇报", 403, report(gB, "m2:t6", workerA));
  await step("汇报人不在组里", 400, report(gA, "m1:t88"));
  await step("worker 在本组汇报", 200, report(gA, "m2:t5", workerA));
  await step("worker 解散本组", 403, app.send("POST", `/work-groups/${gA}/disband`, {}, workerA));
  await step("lead 解散别的组", 403, app.send("POST", `/work-groups/${gB}/disband`, {}, leadA));
  await step("lead 解散本组", 200, app.send("POST", `/work-groups/${gA}/disband`, {}, leadA));
  expect(got).toEqual(want);
});

it("角色只能替本组终端占名额、放名额；强制放要能派角色的角色或交办人", async () => {
  const core = await memoryCore("m1:t2");
  const app = mountMemoryApp(await startMemoryWorkGroups(core));
  const gA = await app.startGroup(805011, LEAD);
  const gB = await app.startGroup(805012, "m1:t2");
  await joinGroup(core, "m2:t5", gA);
  await joinGroup(core, "m2:t6", gB);
  const workerA = app.roleToken("worker", gA);
  const leadA = app.roleToken("lead", gA);
  const { step, got, want } = recorder();
  const acquire = (holder: string, token?: string) => app.send("POST", "/slots/acquire", { scope: REMOTE_APP, holder }, token);
  const release = (holder: string, token?: string, force?: boolean) =>
    app.send("POST", "/slots/release", { scope: REMOTE_APP, holder, ...(force !== undefined ? { force } : {}) }, token);

  // 汇报过就进了花名册，设备离线、终端列不出来时照样认得是本组的。
  await step("本组成员先汇报一次", 200, app.send("POST", `/work-groups/${gA}/report`, { from: "m2:t5", seq: 1, report: doneReport("5") }, workerA));
  await step("替别组的终端占", 403, acquire("m2:t6", workerA));
  await step("替不存在的终端占", 403, acquire("m9:ghost", leadA));
  await step("替本组的终端占", 200, acquire("m2:t5", workerA));
  await step("交办人替别组的终端占", 200, acquire("m2:t6"));
  await step("放别组的", 403, release("m2:t6", workerA));
  await core.setRemoteState("unreachable");
  await step("worker 强制放别组的", 403, release("m2:t6", workerA, true));
  await step("lead 强制放别组的", 403, release("m2:t6", leadA, true));
  await step("lead 强制放本组的", 200, release("m2:t5", leadA, true));
  await step("交办人强制放别组的", 200, release("m2:t6", undefined, true));
  expect(got).toEqual(want);
});

it.each([{ who: "交办人", role: null }, { who: "本组负责人", role: "lead" }])("改队列（$who）：当前单和负责人标签换到队头", async ({ role }) => {
  const qh = await createQueueHarness(123456);
  const app = mountMemoryApp(await startMemoryWorkGroups(qh.core, { ports: qh.ports }));
  const groupId = await app.startGroup();
  const original = (await leadLabels(qh))["orca.name"];
  const token = role === null ? undefined : app.roleToken(role, groupId);

  const changed = await app.send("POST", `/work-groups/${groupId}/queue`, { issues: [201, 202, 203] }, token);
  expect.soft(changed.status, changed.text).toBe(200);
  expect.soft(queueState(qh, groupId)).toMatchObject({ issueNumber: 201, issueQueue: [201, 202, 203] });
  await expectLeadOn(qh, 201, original);
});

it("改队列：重复单号、空队列回 400，本组 worker 回 403，队列、收件箱、负责人标签都不动", async () => {
  const qh = await createQueueHarness(201);
  const app = mountMemoryApp(await startMemoryWorkGroups(qh.core, { ports: qh.ports }));
  const started = await app.send("POST", "/work-groups", { projectId: PROJECT, issueNumber: 201, leadTerminalId: LEAD, issueQueue: [201, 202] });
  const { groupId } = parseJson(started.text, z.looseObject({ groupId: z.string() }));
  const setQueue = (issues: readonly number[], token?: string) => app.send("POST", `/work-groups/${groupId}/queue`, { issues }, token);
  expect(queueState(qh, groupId)).toMatchObject({ issueNumber: 201, issueQueue: [201, 202] });
  const settled = await sideEffects(qh, groupId);
  const { step, got, want } = recorder();
  await step("重复单号", 400, setQueue([301, 302, 301]));
  await step("空队列", 400, setQueue([]));
  await step("本组 worker", 403, setQueue([303], app.roleToken("worker", groupId)));
  expect.soft(got).toEqual(want);
  expect.soft(await sideEffects(qh, groupId)).toEqual(settled);
});

it("起组时带队列；负责人报完成写错单号回 400 INVALID_INPUT，写明当前单号", async () => {
  const qh = await createQueueHarness(101);
  const app = mountMemoryApp(await startMemoryWorkGroups(qh.core, { ports: qh.ports }));
  const started = await app.send("POST", "/work-groups", { projectId: PROJECT, issueNumber: 101, leadTerminalId: LEAD, issueQueue: [101, 102] });
  const { groupId } = parseJson(started.text, z.looseObject({ groupId: z.string() }));
  const refused = await app.send("POST", `/work-groups/${groupId}/report`, { from: LEAD, seq: 1, report: { ...doneReport("1"), issueNumber: 999 } });
  expect(refused.status, refused.text).toBe(400);
  expect(refused.text).toContain("INVALID_INPUT");
  expect(refused.text).toMatch(/current queue head #101(?!\d)/u);
  expect(queueState(qh, groupId)).toEqual({ issueNumber: 101, issueQueue: [101, 102], completedIssues: [] });
});
