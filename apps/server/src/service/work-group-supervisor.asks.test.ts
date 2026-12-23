// 验收测试：#1342 巡检只提醒还没人答的「要你定」（接口口径第 8 节），提醒里带编号；负责人换号的接手提示写明答没答（补充七），换人途中答的也在里面（补充八），最近答过的不受最近几条的限制（补充九）。
// 从「等全部组」的正式入口看提醒，对接的终端看推送；换号也从这里走，看真发给新终端的那段话。不起后台。
import type { AccountBindingEntry, AiProgramEntry, RoleEntry, SupervisorNotice } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import {
  DISPATCH, GROUP_A, LEAD, OWNER, QUESTION, askEntry, callExport, entryIdIn, liaison, rosterDoc, runAsksCleanups, startAsksRig, type AsksRig, type Fields,
} from "../testing/work-group-asks-test-fixture.ts";
import { SupervisorCore } from "../testing/work-groups-supervisor-core-test-fixture.ts";
import { createWorkGroupService } from "./work-group-service.ts";

afterEach(runAsksCleanups);

/** 等一轮巡检，返回里面提到的上报（按 summary，话里的编号先去掉）。 */
async function reportNotices(rig: AsksRig): Promise<readonly string[]> {
  const result = await rig.workGroups().waitAllWorkGroups(OWNER.identity, { timeoutSeconds: 0.05, includeMainAhead: false });
  if (!result.ok) throw new Error(`巡检报错：${JSON.stringify(result)}`);
  return result.output.notices.filter((notice) => notice.kind === "report").map((notice) => notice.summary.replace(/\[entry [^\]]*\]/u, "").trim());
}

it("答过的、被新问法顶掉的不提醒，哪怕还标着没读；没答的照提醒，别的上报不受影响", async () => {
  const rig = await startAsksRig();
  const answer = { at: rig.nowIso, by: { kind: "owner", terminalId: null }, text: "先不迁", via: "sent", deliveredTo: "m1:t5" };
  rig.putInbox(GROUP_A, [
    askEntry("t5#1", { summary: "答过的", answer }), askEntry("t5#2", { summary: "顶掉的", supersededBy: "t5#3" }),
    askEntry("t5#3", { summary: "新问法" }, { version: 2 }), askEntry("t5#4", { summary: "卡住了", kind: "stuck" }, null),
    askEntry("t6#1", { summary: "旧条目" }, null),
  ]);
  expect(await reportNotices(rig)).toEqual(["新问法", "卡住了", "旧条目"]);
  const pushed = rig.textsTo("t8").join("\n");
  for (const gone of ["答过的", "顶掉的"]) expect(pushed).not.toContain(gone);
});

it("标成已读、还没答的照样提醒：读没读跟答没答无关；已读的别的上报不再提醒", async () => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [
    askEntry("t1#1", { summary: "读过没答", read: true }), askEntry("t5#1", { summary: "读过的卡住", kind: "stuck", read: true }, null),
    askEntry("t1#2", { summary: "没读没答" }),
  ]);
  expect(await reportNotices(rig)).toEqual(["读过没答", "没读没答"]);
  expect(rig.textsTo("t8").filter((text) => text.includes("读过没答"))).toHaveLength(1);
});

it("答完、后台重启：不再提醒；没答的重启后还在", async () => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t5#1", { summary: "第一件" }), askEntry("t5#2", { summary: "第二件" })]);
  expect(await reportNotices(rig)).toEqual(["第一件", "第二件"]);
  expect(await rig.answer(LEAD, { entryId: "t5#1", text: "选 A" })).toMatchObject({ ok: true });
  rig.restartWorkGroups();
  expect(await reportNotices(rig)).toEqual(["第二件"]);
  expect(rig.entry("t5#2").answer).toBeUndefined();
  expect(rig.inbox(DISPATCH)).toEqual([]);
});

it("提醒对接的话里带着编号：从话里取出来直接拿去答，答成的就是那一件", async () => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t1#1", { summary: "第一件" }), askEntry("t1#2", { summary: "第二件" })]);
  await reportNotices(rig);
  const reminder = rig.textsTo("t8").find((text) => text.includes("第二件"));

  expect(await rig.answer(liaison(), { entryId: entryIdIn(reminder), text: "选 A" })).toMatchObject({ ok: true, output: { status: "answered" } });

  expect(rig.inbox().map((entry) => entry.answer?.text)).toEqual([undefined, "选 A"]);
  expect(rig.textsTo("t1")).toEqual([expect.stringContaining("选 A")]);
});

/** 接手提示里写着 `id` 的那几条，一条一段。 */
const linesWith = (prompt: string, id: string): readonly string[] =>
  prompt.split(/\n(?=- |#)/u).filter((line) => line.split(/[^\w#:]+/u).includes(id));

const seqs = (count: number): readonly string[] => Array.from({ length: count }, (_, index) => String(index + 1));

it("换号的接手提示：没答的一条不少，不受最近几条的限制；答过的带答复原文，没记的写明没记，顶掉的不列", async () => {
  const numbers = seqs(40);
  const answer = { at: "2026-12-20T07:30:00.000Z", by: { kind: "owner", terminalId: null }, text: "先不迁，**周五**再说", via: "sent", deliveredTo: "m1:t1" };
  const waiting = numbers.map((seq) => askEntry(`t5#${seq}`));
  const done = numbers.map((seq) => askEntry(`t6#${seq}`, { kind: "done", read: true }, null));
  const latest: Fields[] = [
    askEntry("t1#1", { answer }), askEntry("t1#2", {}, { issueNumber: 7 }), askEntry("t1#3", { supersededBy: "t1#4" }), askEntry("t1#4", {}, { version: 2 }),
  ];
  const prompt = z.string().parse(await callExport("../service/work-group-supervisor-relaunch.ts", "buildLeadTakeoverPrompt", [{
    roster: rosterDoc(GROUP_A, { completedIssues: [7] }), inbox: [...waiting, ...done, ...latest], newAccountAlias: "claude-b", reason: "quota", charterText: "charter",
  }]));

  for (const id of [...numbers.map((seq) => `t5#${seq}`), "t1#4"]) expect(linesWith(prompt, id), id).toEqual([expect.stringContaining("no answer yet")]);
  expect(linesWith(prompt, "t1#1")).toEqual([expect.stringMatching(/\banswered\b/u)]);
  expect(linesWith(prompt, "t1#1")[0]).toContain(answer.text);
  expect(linesWith(prompt, "t1#2")).toEqual([expect.stringContaining("no answer was recorded")]);
  expect(linesWith(prompt, "t1#3")).toEqual([]);
});

const PROGRAM: AiProgramEntry = {
  id: "agy", mode: "cli", defaultMachine: "m1", adapter: "builtin:agy", command: ["agy"], modelVendorRules: { gemini: "google" }, statusReporting: "osc7501",
};
const LEAD_ROLE: RoleEntry = {
  id: "lead", layer: 2, displayName: "Lead", summary: "Lead", invocation: "cli", aiProgram: "agy", model: "gemini-4-neon-high", accountAlias: "acct-a",
  canSpawnChildren: true, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only",
};
const BINDINGS: readonly AccountBindingEntry[] = ["acct-a", "acct-b"].map((accountAlias) => ({
  machineId: "m1", accountAlias, adapter: "custom", command: "acct-run", extraArgs: ["--account", accountAlias],
}));
const NEW_LEAD = "t51";
const OUTDATED = "The latest inbox could not be read";
const READ_FAILED = "lead_takeover_inbox_read_failed";
const SECRET = "先不迁，**周五**再说";

/** 换号途中插一手的地方：负责人停住以后巡检还没来时、查额度时、旧终端停了新终端还没起好时、正要写花名册时、换成以后读收件箱时、往新终端发提示时。 */
interface During {
  readonly stalled?: () => Promise<unknown>;
  readonly quota?: () => Promise<unknown>;
  readonly launching?: () => Promise<unknown>;
  readonly swapping?: () => Promise<unknown>;
  readonly inboxRead?: () => { readonly value: null; readonly version: number };
  readonly sending?: (prompt: string) => void;
}

/** t1 额度用完，巡检一轮把它换成 t51；返回这一轮的提醒。 */
async function relaunchLead(rig: AsksRig, during: During): Promise<readonly SupervisorNotice[]> {
  const core = new SupervisorCore(rig.core, { now: rig.now, nowMs: () => rig.now().getTime(), advanceMinutes: () => undefined });
  core.setScreen("t1", "Wait until quota resets (in 2h).");
  await core.setStatus("t1", "blocked");
  await during.stalled?.();
  let quotaReads = 0;
  const groups = createWorkGroupService({
    ...rig.serviceDeps(), configVersion: "a".repeat(64), roles: [LEAD_ROLE], aiPrograms: [PROGRAM], accountBindings: BINDINGS,
    quotaService: {
      listQuota: async () => {
        quotaReads += 1;
        if (quotaReads === 1) await during.quota?.();
        throw new Error("quota is offline");
      },
      resolveAgentQuotaAccount: () => null, dispose: () => undefined,
    },
    herdrClient: {
      ...core.client,
      getDoc: async (params) => {
        if (during.inboxRead !== undefined && core.runs.length > 0 && params.name === `oin-${GROUP_A}`) return during.inboxRead();
        if (core.client.getDoc === undefined) throw new Error("fake herdr-core has no getDoc");
        return core.client.getDoc(params);
      },
    },
    herdrDispatch: {
      ...core.dispatch,
      runTerminal: async (params) => { await during.launching?.(); return core.dispatch.runTerminal(params); },
      setDoc: async (params) => {
        if (params.name === `owg-${GROUP_A}` && core.runs.length > 0) await during.swapping?.();
        if (core.dispatch.setDoc === undefined) throw new Error("fake herdr-core has no setDoc");
        return core.dispatch.setDoc(params);
      },
      sendToTerminal: async (params) => {
        if (params.terminal === NEW_LEAD) during.sending?.(params.text);
        return core.dispatch.sendToTerminal(params);
      },
    },
  });
  try {
    const result = await groups.waitAllWorkGroups(OWNER.identity, { timeoutSeconds: 0.05, includeMainAhead: false });
    if (!result.ok) throw new Error(`巡检报错：${JSON.stringify(result)}`);
    return result.output.notices.filter((notice) => notice.kind.startsWith("quota_"));
  } finally {
    groups.close();
  }
}

/** 真发给新负责人的接手提示里，收件箱那一段。 */
function inboxSentToNewLead(rig: AsksRig): string {
  const [prompt = "", ...more] = rig.textsTo(NEW_LEAD);
  expect(more).toEqual([]);
  return /## Recent Inbox[\s\S]*?(?=\n## )/u.exec(prompt)?.[0] ?? "";
}
const leadOf = (rig: AsksRig): unknown => Reflect.get(Object(rig.core.readDoc(`owg-${GROUP_A}`).value), "leadTerminalId");
const answerFirst = (rig: AsksRig) => (): Promise<unknown> => rig.answer(OWNER, { entryId: "t1#1", text: SECRET });

it.each<{ when: string; toldTo: string; during: (answer: () => Promise<unknown>) => During }>([
  { when: "查额度时", toldTo: "t1", during: (quota) => ({ quota }) },
  { when: "旧终端停了、新终端还没起好时", toldTo: "t8", during: (launching) => ({ launching }) },
  { when: "新终端起好了、花名册还没换时", toldTo: "t8", during: (swapping) => ({ swapping }) },
])("换号途中答的（$when）：发给新负责人的提示写明答过，带答复原文", async ({ toldTo, during }) => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t1#1"), askEntry("t1#2")]);
  const notices = await relaunchLead(rig, during(answerFirst(rig)));

  expect(notices.map((notice) => notice.kind)).toEqual(["quota_relaunched"]);
  expect(rig.textsTo(toldTo).filter((text) => text.includes(SECRET))).toHaveLength(1);
  const inbox = inboxSentToNewLead(rig);
  expect(linesWith(inbox, "t1#1")).toEqual([expect.stringMatching(/\banswered\b/u)]);
  expect(linesWith(inbox, "t1#1")[0]).toContain(SECRET);
  expect(linesWith(inbox, "t1#2")).toEqual([expect.stringContaining("no answer yet")]);
  expect(inbox).not.toContain(OUTDATED);
});

/** 35 条已读的普通上报，把前面的条目挤出最后 30 条。 */
const laterReports = (): readonly Fields[] => seqs(35).map((seq) => askEntry(`t6#${seq}`, { kind: "done", read: true }, null));

it.each<{ when: string; toldTo: string; during: (answer: () => Promise<unknown>) => During }>([
  { when: "换人途中", toldTo: "t8", during: (launching) => ({ launching }) },
  { when: "负责人停住以后、换人以前", toldTo: "t1", during: (stalled) => ({ stalled }) },
])("问题后面压了 35 条上报（答在：$when）：发给新负责人的提示照样写明答过，带答复原文", async ({ toldTo, during }) => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t1#1"), ...laterReports()]);
  const notices = await relaunchLead(rig, during(answerFirst(rig)));

  expect(notices.map((notice) => notice.kind)).toEqual(["quota_relaunched"]);
  expect(rig.textsTo(toldTo).filter((text) => text.includes(SECRET))).toHaveLength(1);
  const inbox = inboxSentToNewLead(rig);
  expect(linesWith(inbox, "t1#1")).toEqual([expect.stringMatching(/\banswered\b/u)]);
  expect(linesWith(inbox, "t1#1")[0]).toContain(SECRET);
});

it("最近答过的按答复时间只列 30 条：更早答过、又不在最后 30 条里的不列；两头都占的只列一遍，先后照收件箱", async () => {
  const rig = await startAsksRig();
  const answered = (id: string, at: string): Fields =>
    askEntry(id, { answer: { at, by: { kind: "owner", terminalId: null }, text: `答复(${id})`, via: "sent", deliveredTo: "m1:t1" } });
  // 答得早的 6 条夹在中间：按收件箱先后取，从哪头取都会取错。
  const early = seqs(21).slice(15).map((seq) => `t5#${seq}`);
  const older = seqs(35).map((seq) => `t5#${seq}`);
  rig.putInbox(GROUP_A, [
    ...older.map((id) => answered(id, early.includes(id) ? "2026-12-19T23:00:00.000Z" : "2026-12-20T07:30:00.000Z")), ...laterReports(),
    answered("t1#1", "2026-12-20T07:40:00.000Z"), answered("t1#2", "2026-12-18T07:00:00.000Z"),
  ]);
  await relaunchLead(rig, {});

  const inbox = inboxSentToNewLead(rig);
  const listed = [...older.filter((id) => !early.includes(id)), "t1#1", "t1#2"];
  expect([...inbox.matchAll(/\[entry ([^\]\s]+)\]/gu)].map((match) => match[1])).toEqual(listed);
  for (const id of listed) expect(linesWith(inbox, id)[0], id).toContain(`答复(${id})`);
  for (const id of early) expect(inbox).not.toContain(`答复(${id})`);
});

it.each([
  { how: "读的时候报错", inboxRead: () => { throw new Error(`bad inbox: ${QUESTION} ${SECRET}`); } },
  { how: "文档不存在", inboxRead: () => ({ value: null, version: 0 }) },
])("换成以后收件箱读不到（$how）：照样换、照样发，写明没读到最新的，原来的条目还在；警告日志不带收件箱内容", async ({ inboxRead }) => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t1#1"), askEntry("t5#1", { summary: "卡住了", kind: "stuck" }, null)]);
  const notices = await relaunchLead(rig, { launching: answerFirst(rig), inboxRead });

  expect(notices.map((notice) => notice.kind)).toEqual(["quota_relaunched"]);
  expect(leadOf(rig)).toBe(NEW_LEAD);
  const inbox = inboxSentToNewLead(rig);
  expect(inbox).toContain(OUTDATED);
  expect(linesWith(inbox, "t1#1")).toEqual([expect.stringContaining("no answer yet")]);
  expect(inbox).toContain("卡住了");
  const warnings = rig.logs.filter((log) => JSON.stringify(log).includes(READ_FAILED));
  expect(warnings).toHaveLength(1);
  for (const text of [QUESTION, SECRET, "卡住了"]) expect(JSON.stringify(warnings)).not.toContain(text);
});

it.each(["起终端", "发提示"])("%s报错、报错里带着整段接手提示：失败原因、推给对接的话和日志里都没有答复原文", async (step) => {
  const rig = await startAsksRig();
  const answer = { at: rig.nowIso, by: { kind: "owner", terminalId: null }, text: SECRET, via: "sent", deliveredTo: "m1:t1" };
  rig.putInbox(GROUP_A, [askEntry("t1#1", { answer })]);
  const prompt = z.string().parse(await callExport("../service/work-group-supervisor-relaunch.ts", "buildLeadTakeoverPrompt", [{
    roster: rosterDoc(GROUP_A), inbox: rig.inbox(), newAccountAlias: "acct-b", reason: "quota", charterText: "charter",
  }]));
  expect(prompt).toContain(SECRET);
  const refuse = (text: string): never => { throw new Error(`refused by core: ${text}`); };
  const notices = await relaunchLead(rig, step === "起终端" ? { launching: () => Promise.reject(new Error(`refused by core: ${prompt}`)) } : { sending: refuse });

  expect(notices).toEqual([expect.objectContaining({ kind: "quota_relaunch_failed", summary: expect.stringContaining("refused by core") as unknown })]);
  for (const seen of [notices, rig.textsTo("t8"), rig.logs]) expect(JSON.stringify(seen)).not.toContain(SECRET);
});
