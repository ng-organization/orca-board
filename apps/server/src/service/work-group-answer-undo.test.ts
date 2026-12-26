// #1537 验收测试（单元层）：从看板回答隔 10 秒再送、撤回、到点送不出去、转交对接、请 AI 去核、回没找到、占位补齐、配置校验。
// 用假时钟控制时间；不起真后台。接口名照 #1537 接口口径和补充一。
import { readFileSync } from "node:fs";
import {
  DEFAULT_ORCHESTRATION_LIMITS,
  IdentitySchema,
  OrchestrationLimitsSchema,
  ProjectIdSchema,
  WorkGroupDocGroupIdSchema,
  WorkGroupInboxDocSchema,
  workGroupInboxDocName,
  workGroupRosterDocName,
  type DecideReportPayload,
  type Identity,
  type WorkGroupInboxEntry,
} from "@orca-board/contract";
import { ORCHESTRATION_DEFAULTS_TOML_PATH, OrchestrationConfigError, loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore, toAddress } from "../testing/work-group-core-test-fixture.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { createWorkGroupAnswerService, type WorkGroupAnswerService } from "./work-group-answer-service.ts";
import { buildInboxAsk, placeReport } from "./work-group-ask-entry.ts";
import { describeAsk, isAwaitingAnswer } from "./work-group-asks.ts";

const GROUP_A = WorkGroupDocGroupIdSchema.parse("wg-1537-undo01");
const PROJECT_ID = ProjectIdSchema.parse("repo:abcdef0123456789");
const INBOX_A = workGroupInboxDocName(GROUP_A);
const START_ISO = "2026-12-25T10:00:00.000Z";
const START_MS = Date.parse(START_ISO);
const LEAD = "m1:t1";
const WORKER = "m1:t5";
const LIAISON = "m1:t8";
const SECRET = "选 A，先不做迁移，周五再定";

const OWNER: Identity = { kind: "owner" };
const LEAD_ID: Identity = IdentitySchema.parse({
  kind: "role", role: "lead", machineCode: "m1", projectId: PROJECT_ID, workGroupId: `m1:${GROUP_A}`, issueNumber: 1537,
});
const WORKER_ID: Identity = IdentitySchema.parse({
  kind: "role", role: "worker", machineCode: "m1", projectId: PROJECT_ID, workGroupId: `m1:${GROUP_A}`, issueNumber: 1537,
});

function askEntry(id: string, from: string, fromLead: boolean, extra: Partial<WorkGroupInboxEntry> = {}): WorkGroupInboxEntry {
  return {
    id, seq: 1, time: START_ISO, from, role: fromLead ? "lead" : "worker", kind: "decide", summary: "Migrate now?", links: [], read: false,
    ask: {
      question: "Migrate now?", options: ["Migrate", "Wait"], recommendation: "Wait", reason: "No rollback window",
      optionEffects: [null, null], version: 1, since: START_ISO, fromLead, issueNumber: 1537, projectId: PROJECT_ID,
    },
    ...extra,
  };
}

const tearDowns: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (tearDowns.length > 0) await tearDowns.pop()?.();
});

interface Rig {
  readonly core: FakeWorkGroupCore;
  readonly service: WorkGroupAnswerService;
  readonly logged: unknown[];
  readonly pushed: unknown[];
  setUndoSeconds(seconds: number): void;
  entry(id: string): WorkGroupInboxEntry | undefined;
}

async function createRig(
  entries: readonly WorkGroupInboxEntry[],
  options: { readonly undoSeconds?: number; readonly send?: HerdrDispatchPort["sendToTerminal"] } = {},
): Promise<Rig> {
  vi.useFakeTimers();
  vi.setSystemTime(START_MS);
  let undoSeconds = options.undoSeconds ?? 10;
  const core = new FakeWorkGroupCore("/tmp/work-undo");
  await core.addTerminal(LEAD, { group: GROUP_A, "orca.role": "lead" });
  await core.addTerminal(WORKER, { group: GROUP_A, "orca.role": "worker" });
  await core.addTerminal(LIAISON, { "orca.role": "liaison", "orca.project": PROJECT_ID });
  core.writeDocDirect("owg-index", { groups: [GROUP_A] });
  core.writeDocDirect(workGroupRosterDocName(GROUP_A), {
    groupId: GROUP_A, projectId: PROJECT_ID, issueNumber: 1537, issueQueue: [1537], completedIssues: [], leadTerminalId: LEAD,
    configVersion: "a".repeat(64), createdAt: START_ISO, members: [], worktrees: [],
  });
  core.writeDocDirect(INBOX_A, { groupId: GROUP_A, entries });
  const logged: unknown[] = [];
  const pushed: unknown[] = [];
  const logger: ServerLogger = { ...createNoopLogger(), info: (...args) => { logged.push(args); }, warn: (...args) => { logged.push(args); } };
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 1, now: () => new Date() });
  const publish = eventBus.publishInboxChanged.bind(eventBus);
  eventBus.publishInboxChanged = (...args) => {
    const event = publish(...args);
    pushed.push(event);
    return event;
  };
  const boardService = createBoardService({
    herdrClient: core.client, store, logger, eventBus,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined,
    },
    activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  tearDowns.push(async () => {
    await boardService.stop();
    store.close();
  });
  const herdrDispatch: HerdrDispatchPort = { ...core.dispatch, ...(options.send !== undefined ? { sendToTerminal: options.send } : {}) };
  const service = createWorkGroupAnswerService({
    herdrClient: core.client,
    herdrDispatch,
    boardService,
    store,
    eventBus,
    logger,
    now: () => new Date(),
    getOrchestration: () => ({ limits: { ...DEFAULT_ORCHESTRATION_LIMITS, answerUndoSeconds: undoSeconds } }),
  });
  return {
    core,
    service,
    logged,
    pushed,
    setUndoSeconds: (seconds) => { undoSeconds = seconds; },
    entry: (id) => WorkGroupInboxDocSchema.parse(core.readDoc(INBOX_A).value).entries.find((item) => item.id === id),
  };
}

function expectNoSecret(rig: Rig, text = SECRET): void {
  expect(JSON.stringify([rig.pushed, rig.logged])).not.toContain(text);
}

describe("#1537 延迟发送与撤回（假时钟）", () => {
  it("收下后 9 秒内仍算没答且持久化 pending；到 10 秒送到只送一遍，answer.at 为送到时刻，推送无原文", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false)]);
    const accepted = await rig.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true });
    expect(accepted).toMatchObject({
      ok: true,
      output: {
        status: "pending",
        entry: {
          id: "e1",
          pending: { text: SECRET, by: { kind: "owner", terminalId: null }, version: 1, acceptedAt: START_ISO, sendAt: "2026-12-25T10:00:10.000Z", toLiaison: false },
        },
      },
    });
    const storedAfterAccept = rig.entry("e1");
    expect(storedAfterAccept, "收下后文档里必须有该条目").toBeDefined();
    if (storedAfterAccept === undefined) throw new Error("expected storedAfterAccept to be defined");
    expect(storedAfterAccept.answer, "收下不许写成已答").toBeUndefined();
    expect(storedAfterAccept.pending, "准备送的必须写进文档，不能只放内存").toBeDefined();
    expect(isAwaitingAnswer(storedAfterAccept)).toBe(true);
    expect(describeAsk(storedAfterAccept, null)).toBe("waiting");
    expect(rig.pushed).toHaveLength(1);
    expectNoSecret(rig);

    await vi.advanceTimersByTimeAsync(9_000);
    expect(rig.core.sends).toHaveLength(0);
    expect(rig.entry("e1")?.answer).toBeUndefined();
    expect(rig.entry("e1")?.pending).toBeDefined();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(rig.core.sendsTo(WORKER)).toHaveLength(1);
    expect(rig.core.sendsTo(WORKER)[0]?.text).toContain(SECRET);
    expect(rig.core.sendsTo(LIAISON)).toHaveLength(1);
    const delivered = rig.entry("e1");
    expect(delivered?.pending).toBeUndefined();
    expect(delivered?.answer).toEqual({
      at: "2026-12-25T10:00:10.000Z",
      by: { kind: "owner", terminalId: null },
      text: SECRET,
      via: "sent",
      deliveredTo: WORKER,
      viaLiaison: false,
      copiedToLiaison: true,
    });
    expect(rig.pushed).toHaveLength(2);
    expectNoSecret(rig);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(rig.core.sendsTo(WORKER)).toHaveLength(1);
  });

  it("配置改成 5 秒按 5 秒来；已收下的不随之后改配置变 sendAt", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false)], { undoSeconds: 5 });
    await rig.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true });
    rig.setUndoSeconds(30);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(rig.core.sends).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(rig.core.sendsTo(WORKER)).toHaveLength(1);
    expect(rig.entry("e1")?.answer?.at).toBe("2026-12-25T10:00:05.000Z");
  });

  it("9 秒时撤回：对方始终没收到，能重新回答；再撤回回 nothing_pending", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false)]);
    await rig.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true });
    await vi.advanceTimersByTimeAsync(9_000);

    const undone = await rig.service.undoAnswer(OWNER, { groupId: GROUP_A, entryId: "e1" });
    expect(undone).toMatchObject({ ok: true, output: { status: "undone", entry: { id: "e1" } } });
    expect(rig.entry("e1")?.pending).toBeUndefined();
    expect(rig.entry("e1")?.answer).toBeUndefined();
    expect(rig.pushed).toHaveLength(2);
    expectNoSecret(rig);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(rig.core.sends, "撤回以后不许照送").toHaveLength(0);

    expect(await rig.service.undoAnswer(OWNER, { groupId: GROUP_A, entryId: "e1" })).toMatchObject({ ok: true, output: { status: "nothing_pending" } });
    expect(await rig.service.answer(OWNER, { entryId: "e1", text: "重新答" })).toMatchObject({ ok: true, output: { status: "answered" } });
    expect(rig.core.sendsTo(WORKER)).toHaveLength(1);
    expect(rig.core.sendsTo(WORKER)[0]?.text).toContain("重新答");
  });

  it("撤回与到点撞在一起：要么撤了、要么送了，返回值和实际状态一致", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false)]);
    await rig.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true });
    const [undoRes] = await Promise.all([
      (async () => {
        await vi.advanceTimersByTimeAsync(10_000);
        return rig.service.undoAnswer(OWNER, { groupId: GROUP_A, entryId: "e1" });
      })(),
    ]);
    expect(undoRes.ok).toBe(true);
    if (!undoRes.ok) throw new Error("expected undoRes.ok to be true");
    const saved = rig.entry("e1");
    const expectedOutcome = undoRes.output.status === "undone"
      ? { status: "undone", sendCount: 0, answer: undefined }
      : { status: "already_answered", sendCount: 1, answer: undoRes.output.entry.answer };
    expect({
      status: undoRes.output.status,
      sendCount: rig.core.sendsTo(WORKER).length,
      answer: saved?.answer,
    }).toEqual(expectedOutcome);
  });

  it("连点两次 undoable：不换内容、只送一遍", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false)]);
    const first = await rig.service.answer(OWNER, { entryId: "e1", text: "第一句", undoable: true });
    const second = await rig.service.answer(OWNER, { entryId: "e1", text: "第二句", undoable: true });
    expect(first).toMatchObject({ ok: true, output: { status: "pending", entry: { pending: { text: "第一句" } } } });
    expect(second).toMatchObject({ ok: true, output: { status: "pending", entry: { pending: { text: "第一句" } } } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rig.core.sendsTo(WORKER)).toHaveLength(1);
    expect(rig.core.sendsTo(WORKER)[0]?.text).toContain("第一句");
  });

  it("等着的时候别人先答了：马上送并去掉 pending，到点不再送", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false)]);
    await rig.service.answer(OWNER, { entryId: "e1", text: "交办人的", undoable: true });
    const leadAns = await rig.service.answer(LEAD_ID, { entryId: "e1", text: "负责人先答" }, LEAD);
    expect(leadAns).toMatchObject({ ok: true, output: { status: "answered", entry: { answer: { text: "负责人先答" } } } });
    expect(rig.entry("e1")?.pending).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rig.core.sendsTo(WORKER)).toHaveLength(1);
    expect(rig.core.sendsTo(WORKER)[0]?.text).toContain("负责人先答");
  });

  it("收下时就没人可送：当场 BACKEND_UNAVAILABLE，不写 pending", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false)]);
    await rig.core.finish(WORKER);
    await rig.core.finish(LEAD);
    await rig.core.finish(LIAISON);
    expect(await rig.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true })).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
    expect(rig.entry("e1")?.pending).toBeUndefined();
  });

  it("等着的时候问题更新了：不送，最新版记 unsent（question_changed），旧的去掉 pending", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false)]);
    await rig.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true });
    const nextAsk = askEntry("e2", WORKER, false).ask;
    if (nextAsk === undefined) throw new Error("expected ask on e2");
    rig.core.writeDocDirect(INBOX_A, {
      groupId: GROUP_A,
      entries: [
        askEntry("e1", WORKER, false, { supersededBy: "e2", pending: rig.entry("e1")?.pending }),
        askEntry("e2", WORKER, false, { ask: { ...nextAsk, version: 2, question: "New question?" } }),
      ],
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rig.core.sends, "不核版本就会误送").toHaveLength(0);
    expect(rig.entry("e1")?.pending).toBeUndefined();
    expect(rig.entry("e2")?.unsent).toEqual({ text: SECRET, acceptedAt: START_ISO, reason: "question_changed" });
    expect(rig.pushed).toHaveLength(2);
    expectNoSecret(rig);
  });

  it("到点时问题更新了且最新版已答：只清旧 pending，不写 unsent", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false)]);
    await rig.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true });
    const answered = {
      at: "2026-12-25T10:00:05.000Z", by: { kind: "owner" as const, terminalId: null }, text: "已答新版",
      via: "sent" as const, deliveredTo: WORKER, viaLiaison: false, copiedToLiaison: true,
    };
    const nextAsk = askEntry("e2", WORKER, false).ask;
    if (nextAsk === undefined) throw new Error("expected ask on e2");
    rig.core.writeDocDirect(INBOX_A, {
      groupId: GROUP_A,
      entries: [
        askEntry("e1", WORKER, false, { supersededBy: "e2", pending: rig.entry("e1")?.pending }),
        askEntry("e2", WORKER, false, { ask: { ...nextAsk, version: 2 }, answer: answered }),
      ],
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rig.entry("e1")?.pending).toBeUndefined();
    expect(rig.entry("e2")?.unsent).toBeUndefined();
    expect(rig.entry("e2")?.answer).toEqual(answered);
  });

  it("到点送不出去（nobody_left / send_failed）：pending 换 unsent，仍算没答，推送无原文", async () => {
    const rigNobody = await createRig([askEntry("e1", WORKER, false)]);
    await rigNobody.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true });
    await rigNobody.core.finish(WORKER);
    await rigNobody.core.finish(LEAD);
    await rigNobody.core.finish(LIAISON);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rigNobody.entry("e1")?.pending).toBeUndefined();
    expect(rigNobody.entry("e1")?.answer).toBeUndefined();
    expect(rigNobody.entry("e1")?.unsent).toEqual({ text: SECRET, acceptedAt: START_ISO, reason: "nobody_left" });
    expectNoSecret(rigNobody);

    let shouldFail = false;
    const rigFail = await createRig([askEntry("e2", WORKER, false)], {
      send: (params) => (shouldFail ? Promise.reject(new Error(`failed: ${params.text}`)) : Promise.resolve({ turn: 1 })),
    });
    await rigFail.service.answer(OWNER, { entryId: "e2", text: SECRET, undoable: true });
    shouldFail = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rigFail.entry("e2")?.pending).toBeUndefined();
    expect(rigFail.entry("e2")?.answer).toBeUndefined();
    expect(rigFail.entry("e2")?.unsent).toEqual({ text: SECRET, acceptedAt: START_ISO, reason: "send_failed" });
    expectNoSecret(rigFail);

    shouldFail = false;
    expect(await rigFail.service.answer(OWNER, { entryId: "e2", text: "重试成功" })).toMatchObject({ ok: true, output: { status: "answered" } });
    expect(rigFail.entry("e2")?.unsent).toBeUndefined();
  });

  it("没送出时把原因带出来：对应电脑连不上、都关了、送不出去、读不到终端各是各的", async () => {
    const offline = await createRig([askEntry("e1", "m9:t5", false)]);
    expect(await offline.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true })).toMatchObject({ ok: false, reason: "machine_offline" });
    expect(await offline.service.checkAnswer(OWNER, { groupId: GROUP_A, entryId: "e1" })).toMatchObject({ ok: false, reason: "machine_offline" });

    const closed = await createRig([askEntry("e1", WORKER, false)]);
    for (const terminal of [WORKER, LEAD, LIAISON]) await closed.core.finish(terminal);
    expect(await closed.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true })).toMatchObject({ ok: false, reason: "nobody_left" });

    const unsendable = await createRig([askEntry("e1", WORKER, false)], { send: () => Promise.reject(new Error("terminal is gone")) });
    expect(await unsendable.service.answer(OWNER, { entryId: "e1", text: SECRET })).toMatchObject({ ok: false, reason: "send_failed" });

    const unreadable = await createRig([askEntry("e1", WORKER, false)]);
    vi.spyOn(unreadable.core.client, "listTerminals").mockRejectedValue(new Error("terminals unreadable"));
    expect(await unreadable.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true })).toMatchObject({ ok: false, reason: "read_failed" });
  });

  it("转交对接时没有对接在：当场和到点都写没有对接，不写成提问的 AI 已关闭", async () => {
    const atOnce = await createRig([askEntry("e1", WORKER, false)]);
    await atOnce.core.finish(LIAISON);
    expect(await atOnce.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true, toLiaison: true })).toMatchObject({ ok: false, reason: "no_liaison" });

    const whenDue = await createRig([askEntry("e1", WORKER, false)]);
    await whenDue.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true, toLiaison: true });
    await whenDue.core.finish(LIAISON);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(whenDue.entry("e1")?.pending).toBeUndefined();
    expect(whenDue.entry("e1")?.unsent).toEqual({ text: SECRET, acceptedAt: START_ISO, reason: "no_liaison" });
    expect(whenDue.core.sendsTo(WORKER)).toHaveLength(0);
  });

  it("抄送对接失败：照样算送到，copiedToLiaison 为 false", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false)], {
      send: (params) => (toAddress(params.terminal) === toAddress(LIAISON) ? Promise.reject(new Error("liaison offline")) : Promise.resolve({ turn: 1 })),
    });
    const res = await rig.service.answer(OWNER, { entryId: "e1", text: SECRET });
    expect(res).toMatchObject({ ok: true, output: { status: "answered", entry: { answer: { deliveredTo: WORKER, viaLiaison: false, copiedToLiaison: false } } } });
  });

  it("toLiaison：直接送对接并写明原来问的是谁，viaLiaison=true；无对接报 BACKEND_UNAVAILABLE", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false)]);
    const res = await rig.service.answer(OWNER, { entryId: "e1", text: SECRET, toLiaison: true });
    expect(res).toMatchObject({ ok: true, output: { status: "answered", entry: { answer: { deliveredTo: LIAISON, viaLiaison: true, copiedToLiaison: false } } } });
    expect(rig.core.sendsTo(WORKER)).toHaveLength(0);
    expect(rig.core.sendsTo(LIAISON)).toHaveLength(1);
    expect(rig.core.sendsTo(LIAISON)[0]?.text).toContain(WORKER);

    const rigNoLiaison = await createRig([askEntry("e2", WORKER, false)]);
    await rigNoLiaison.core.finish(LIAISON);
    expect(await rigNoLiaison.service.answer(OWNER, { entryId: "e2", text: SECRET, toLiaison: true })).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
    expect(rigNoLiaison.entry("e2")?.answer).toBeUndefined();
  });
});

describe("#1537 权限、checkAnswer、notFound 与占位补齐", () => {
  it("非交办人不能带 undoable/toLiaison，也不能调 undoAnswer/checkAnswer/listAsks；互斥参数 INVALID_INPUT", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false)]);
    expect(await rig.service.answer(LEAD_ID, { entryId: "e1", text: SECRET, undoable: true }, LEAD)).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await rig.service.answer(LEAD_ID, { entryId: "e1", text: SECRET, toLiaison: true }, LEAD)).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await rig.service.undoAnswer(LEAD_ID, { groupId: GROUP_A, entryId: "e1" })).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await rig.service.checkAnswer(LEAD_ID, { groupId: GROUP_A, entryId: "e1" })).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await rig.service.listAsks(LEAD_ID)).toMatchObject({ ok: false, code: "FORBIDDEN" });

    expect(await rig.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true, received: true })).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(await rig.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true, notFound: true })).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(await rig.service.answer(OWNER, { entryId: "e1", text: SECRET, notFound: true, received: true })).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  });

  it("checkAnswer 发话写明 --received 和 --not-found；notFound 记上时间和查了哪里；再请核清空 notFound", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false)]);
    expect(await rig.service.answer(WORKER_ID, { entryId: "e1", text: "没找到", notFound: true }, WORKER)).toMatchObject({ ok: false, code: "INVALID_INPUT" });

    const checked = await rig.service.checkAnswer(OWNER, { groupId: GROUP_A, entryId: "e1" });
    expect(checked).toMatchObject({ ok: true, output: { entry: { check: { askedAt: START_ISO, notFoundAt: null, notFoundText: null } } } });
    const checkMsg = rig.core.sendsTo(WORKER)[0]?.text ?? "";
    expect(checkMsg).toContain("--received");
    expect(checkMsg).toContain("--not-found");

    await vi.advanceTimersByTimeAsync(5_000);
    const nf = await rig.service.answer(WORKER_ID, { entryId: "e1", text: "查过对话记录，没找到", notFound: true }, WORKER);
    expect(nf).toMatchObject({
      ok: true,
      output: { status: "not_found", entry: { check: { askedAt: START_ISO, notFoundAt: "2026-12-25T10:00:05.000Z", notFoundText: "查过对话记录，没找到" } } },
    });
    expect(rig.entry("e1")?.answer).toBeUndefined();
    expect(rig.pushed).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(5_000);
    const rechecked = await rig.service.checkAnswer(OWNER, { groupId: GROUP_A, entryId: "e1" });
    expect(rechecked).toMatchObject({ ok: true, output: { entry: { check: { askedAt: "2026-12-25T10:00:10.000Z", notFoundAt: null, notFoundText: null } } } });

    const resolved = await rig.service.answer(WORKER_ID, { entryId: "e1", text: "找到了", received: true }, WORKER);
    expect(resolved).toMatchObject({ ok: true, output: { status: "answered", entry: { answer: { via: "received", viaLiaison: false, copiedToLiaison: false } } } });
    expect(rig.entry("e1")?.check).toBeUndefined();
  });

  it("有 pending 时 checkAnswer 报 INVALID_INPUT；已答或被顶掉的不发话直接返回；送不到不写 check", async () => {
    const rig = await createRig([askEntry("e1", WORKER, false), askEntry("e2", WORKER, false)]);
    await rig.service.answer(OWNER, { entryId: "e1", text: SECRET, undoable: true });
    expect(await rig.service.checkAnswer(OWNER, { groupId: GROUP_A, entryId: "e1" })).toMatchObject({ ok: false, code: "INVALID_INPUT" });

    await rig.core.finish(WORKER);
    await rig.core.finish(LEAD);
    await rig.core.finish(LIAISON);
    expect(await rig.service.checkAnswer(OWNER, { groupId: GROUP_A, entryId: "e2" })).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
    expect(rig.entry("e2")?.check).toBeUndefined();
  });

  it("fillPlaceholder：正式上报换掉标签补来的占位时留住 pending、unsent、check", () => {
    const report: DecideReportPayload = { kind: "decide", question: "Migrate now?", options: ["A", "B"], recommendation: "A", reason: "Safer" };
    const pending = {
      text: SECRET, by: { kind: "owner" as const, terminalId: null }, version: 1,
      acceptedAt: START_ISO, sendAt: "2026-12-25T10:00:10.000Z", toLiaison: false,
    };
    const unsent = { text: "old", acceptedAt: START_ISO, reason: "send_failed" as const };
    const check = { askedAt: START_ISO, notFoundAt: null, notFoundText: null };
    const placeholder: WorkGroupInboxEntry = { ...askEntry("e1", WORKER, false, { recoveredFromLabel: true, pending, unsent, check }), ask: undefined };
    const full = askEntry("e1", WORKER, false, { ask: buildInboxAsk(report, { fromLead: false, issueNumber: 1537, projectId: PROJECT_ID }, START_ISO) });
    const placed = placeReport({ entries: [placeholder], report: full, existing: placeholder, isOwn: () => true });
    expect(placed).toMatchObject({ ok: true, changed: true, entry: { recoveredFromLabel: false, pending, unsent, check } });
  });
});

describe("#1537 配置 [limits] answer_undo_seconds", () => {
  it("默认 10，边界 1..60，拒绝 0、负数、超上限、小数", () => {
    expect(OrchestrationLimitsSchema.parse({}).answerUndoSeconds).toBe(10);
    expect(OrchestrationLimitsSchema.parse({ answerUndoSeconds: 1 }).answerUndoSeconds).toBe(1);
    expect(OrchestrationLimitsSchema.parse({ answerUndoSeconds: 60 }).answerUndoSeconds).toBe(60);
    for (const bad of [0, -1, 61, 1.5]) {
      expect(OrchestrationLimitsSchema.safeParse({ answerUndoSeconds: bad }).success, String(bad)).toBe(false);
    }
  });

  it("默认表缺 answer_undo_seconds 或覆盖写负数时拒绝启动并写明 limits.answer_undo_seconds", async () => {
    const baseLines = readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8").split(/\r?\n/u);
    const missingToml = `${baseLines.filter((line) => !/^answer_undo_seconds\s*=/u.test(line)).join("\n")}\n`;
    const missingErr: unknown = await loadOrchestrationConfig({ defaultsToml: missingToml, defaultsSource: "orchestration-tables.toml" })
      .catch((err: unknown) => err);
    expect(missingErr).toBeInstanceOf(OrchestrationConfigError);
    if (!(missingErr instanceof OrchestrationConfigError)) throw new Error("expected OrchestrationConfigError");
    expect(missingErr.issues.map((issue) => issue.path)).toContain("limits.answer_undo_seconds");

    const overrideErr: unknown = await loadOrchestrationConfig({ localOverridePath: "/virtual/1537.toml", localOverrideToml: "[limits]\nanswer_undo_seconds = -5\n" })
      .catch((err: unknown) => err);
    expect(overrideErr).toBeInstanceOf(OrchestrationConfigError);
    if (!(overrideErr instanceof OrchestrationConfigError)) throw new Error("expected OrchestrationConfigError");
    expect(overrideErr.issues[0]?.path).toBe("limits.answer_undo_seconds");
  });
});
