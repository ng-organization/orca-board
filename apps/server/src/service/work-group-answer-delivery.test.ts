// 答复服务在内存里跑：假 herdr-core 上一个组、一条负责人报的「要你定」。看送给了谁、收件箱写成什么样、日志和推送里有没有原文。
import {
  AgentIdSchema, IdentitySchema, ProjectIdSchema, WorkGroupDocGroupIdSchema, WorkGroupInboxDocSchema, workGroupInboxDocName, workGroupRosterDocName,
  type Identity, type WorkGroupInboxEntry,
} from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-group-core-test-fixture.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { createWorkGroupAnswerService, type WorkGroupAnswerService } from "./work-group-answer-service.ts";

const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-101-answer");
const PROJECT_ID = ProjectIdSchema.parse("repo:abcdef0123456789");
const INBOX = workGroupInboxDocName(GROUP_ID);
const NOW = "2026-12-23T00:00:00.000Z";
const LEAD = "m1:t1";
const MEMBER = "m1:t5";
const NEW_LEAD = "m1:t7";
const LIAISON = "m1:t9";
const SECRET = "choose A and skip the migration";

const OWNER: Identity = { kind: "owner" };
const LEAD_IDENTITY = roleIdentity("lead");
const MEMBER_IDENTITY = roleIdentity("worker");

function roleIdentity(role: string): Identity {
  return IdentitySchema.parse({ kind: "role", role, machineCode: "m1", projectId: PROJECT_ID, workGroupId: `m1:${GROUP_ID}`, issueNumber: 101 });
}

function askEntry(id: string, from: string, fromLead: boolean, extra: Partial<WorkGroupInboxEntry> = {}): unknown {
  return {
    id, seq: 1, time: NOW, from, role: fromLead ? "lead" : "worker", kind: "decide", summary: "Which way?", links: [], read: false,
    ask: {
      question: "Which way?", options: ["A", "B"], recommendation: "A", reason: "Cheaper", needs: "decide", optionEffects: [null, null],
      version: 1, since: NOW, fromLead, issueNumber: 101, projectId: PROJECT_ID,
    },
    ...extra,
  };
}

const tearDowns: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (tearDowns.length > 0) await tearDowns.pop()?.();
});

interface Rig {
  readonly core: FakeWorkGroupCore;
  readonly service: WorkGroupAnswerService;
  readonly logged: unknown[];
  readonly pushed: unknown[];
}

async function rig(entries: readonly unknown[], options: { readonly lead?: string; readonly send?: HerdrDispatchPort["sendToTerminal"] } = {}): Promise<Rig> {
  const core = new FakeWorkGroupCore("/tmp/work-answer");
  await core.addTerminal(LEAD, { group: GROUP_ID, "orca.role": "lead" });
  await core.addTerminal(MEMBER, { group: GROUP_ID, "orca.role": "worker" });
  await core.addTerminal(LIAISON, { "orca.role": "liaison", "orca.project": PROJECT_ID });
  core.writeDocDirect(workGroupRosterDocName(GROUP_ID), {
    groupId: GROUP_ID, projectId: PROJECT_ID, issueNumber: 101, issueQueue: [101], leadTerminalId: options.lead ?? LEAD,
    configVersion: "a".repeat(64), createdAt: NOW, members: [], worktrees: [],
  });
  core.writeDocDirect(INBOX, { groupId: GROUP_ID, entries });
  const logged: unknown[] = [];
  const pushed: unknown[] = [];
  const logger: ServerLogger = { ...createNoopLogger(), warn: (...args) => { logged.push(args); } };
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 1 });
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
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  tearDowns.push(async () => {
    await boardService.stop();
    store.close();
  });
  const herdrDispatch: HerdrDispatchPort = { ...core.dispatch, ...(options.send !== undefined ? { sendToTerminal: options.send } : {}) };
  const service = createWorkGroupAnswerService({ herdrClient: core.client, herdrDispatch, boardService, store, eventBus, logger, now: () => new Date(NOW) });
  return { core, service, logged, pushed };
}

function entryNow({ core }: Rig, id: string): WorkGroupInboxEntry | undefined {
  return WorkGroupInboxDocSchema.parse(core.readDoc(INBOX).value).entries.find((entry) => entry.id === id);
}

describe("答「要你定」：送给谁、记成什么", () => {
  it("交办人答负责人报的：送到负责人，写上已答，抄一份给对接，推送里没有原文", async () => {
    const world = await rig([askEntry("e1", LEAD, true)]);
    const result = await world.service.answer(OWNER, { entryId: "e1", text: SECRET });
    expect(result).toMatchObject({ ok: true, output: { status: "answered" } });
    expect(world.core.sendsTo(LEAD).map((send) => send.text)).toEqual([expect.stringContaining(SECRET)]);
    expect(world.core.sendsTo(LIAISON).map((send) => send.text)).toEqual([expect.stringContaining(SECRET)]);
    expect(entryNow(world, "e1")?.answer).toEqual({ at: NOW, by: { kind: "owner", terminalId: null }, text: SECRET, via: "sent", deliveredTo: LEAD, viaLiaison: false, copiedToLiaison: true });
    expect(world.pushed).toEqual([expect.objectContaining({ kind: "inbox_changed", projectId: PROJECT_ID, groupId: GROUP_ID })]);
    expect(JSON.stringify([world.pushed, world.logged])).not.toContain(SECRET);
  });

  it("负责人换过号：送给现任的，不送旧的", async () => {
    const world = await rig([askEntry("e1", LEAD, true)], { lead: NEW_LEAD });
    await world.core.addTerminal(NEW_LEAD, { group: GROUP_ID, "orca.role": "lead" });
    await world.service.answer(OWNER, { entryId: "e1", text: SECRET });
    expect(world.core.sendsTo(NEW_LEAD)).toHaveLength(1);
    expect(world.core.sendsTo(LEAD)).toHaveLength(0);
  });

  it("报的关了、负责人也不在：交给对接，写明原来问的已经关了，不重复抄送", async () => {
    const world = await rig([askEntry("e1", LEAD, true)]);
    await world.core.finish(LEAD);
    await world.service.answer(OWNER, { entryId: "e1", text: SECRET });
    const texts = world.core.sendsTo(LIAISON).map((send) => send.text);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("has closed");
  });

  it("谁都不在：报错，仍算没答", async () => {
    const world = await rig([askEntry("e1", LEAD, true)]);
    await world.core.finish(LEAD);
    await world.core.finish(LIAISON);
    expect(await world.service.answer(OWNER, { entryId: "e1", text: SECRET })).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
    expect(entryNow(world, "e1")?.answer).toBeUndefined();
  });

  it("负责人答组员的：不抄给对接", async () => {
    const world = await rig([askEntry("e2", MEMBER, false)]);
    const result = await world.service.answer(LEAD_IDENTITY, { entryId: "e2", text: SECRET }, LEAD);
    expect(result).toMatchObject({ ok: true, output: { entry: { answer: { by: { kind: "lead", terminalId: LEAD } } } } });
    expect(world.core.sendsTo(LIAISON)).toHaveLength(0);
  });
});

describe("答「要你定」：只送一遍、先送再写", () => {
  it("两个人同时答：只送一遍，后一个拿到上次的", async () => {
    const world = await rig([askEntry("e1", LEAD, true)]);
    const results = await Promise.all(["first", "second"].map((text) => world.service.answer(OWNER, { entryId: "e1", text })));
    expect(results.map((result) => (result.ok ? result.output.status : result.code))).toEqual(["answered", "already_answered"]);
    expect(world.core.sendsTo(LEAD)).toHaveLength(1);
  });

  it("写的时候撞上别人在写：只重写，不重送", async () => {
    const world = await rig([askEntry("e1", LEAD, true)]);
    world.core.injectConcurrentWrite(INBOX, (current) => current.value);
    expect(await world.service.answer(OWNER, { entryId: "e1", text: SECRET })).toMatchObject({ ok: true });
    expect(world.core.setDocCount(INBOX)).toBe(2);
    expect(world.core.sendsTo(LEAD)).toHaveLength(1);
  });

  it("送不到：不写，日志里没有原文", async () => {
    const world = await rig([askEntry("e1", LEAD, true)], { send: ({ text }) => Promise.reject(new Error(`cannot send ${text}`)) });
    expect(await world.service.answer(OWNER, { entryId: "e1", text: SECRET })).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
    expect(world.core.setDocCount(INBOX)).toBe(0);
    expect(world.pushed).toEqual([]);
    expect(world.logged).not.toEqual([]);
    expect(JSON.stringify(world.logged)).not.toContain(SECRET);
  });

  it("送到了、写不进去：报错，仍算没答", async () => {
    const world = await rig([askEntry("e1", LEAD, true)]);
    world.core.conflictForever(INBOX);
    expect(await world.service.answer(OWNER, { entryId: "e1", text: SECRET })).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
    expect(world.core.sendsTo(LEAD)).toHaveLength(1);
    expect(entryNow(world, "e1")?.answer).toBeUndefined();
    expect(world.pushed).toEqual([]);
  });

  it("收下以后、送出去以前问法改了：不送，返回新问法", async () => {
    const world = await rig([askEntry("e1", LEAD, true)]);
    const accepted = await world.service.acceptAnswer(OWNER, { entryId: "e1", text: SECRET });
    if (!accepted.ok) throw new Error(accepted.code);
    world.core.writeDocDirect(INBOX, { groupId: GROUP_ID, entries: [askEntry("e1", LEAD, true, { supersededBy: "e3" }), askEntry("e3", LEAD, true)] });
    expect(await world.service.deliverAnswer(accepted.output)).toMatchObject({ ok: true, output: { status: "superseded", entry: { id: "e3" } } });
    expect(world.core.sends).toHaveLength(0);
  });

  it("拿旧版来答：不送", async () => {
    const world = await rig([askEntry("e1", LEAD, true)]);
    expect(await world.service.answer(OWNER, { entryId: "e1", text: SECRET, version: 2 })).toMatchObject({ ok: true, output: { status: "superseded" } });
    expect(world.core.sends).toHaveLength(0);
  });
});

describe("答「要你定」：谁能答", () => {
  it("--received 只记不送；自己报的不带它就不许答", async () => {
    const world = await rig([askEntry("e2", MEMBER, false)]);
    expect(await world.service.answer(MEMBER_IDENTITY, { entryId: "e2", text: SECRET }, MEMBER)).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await world.service.answer(MEMBER_IDENTITY, { entryId: "e2", text: SECRET, received: true }, MEMBER)).toMatchObject({
      ok: true, output: { status: "answered", entry: { answer: { via: "received", deliveredTo: null, by: { kind: "self", terminalId: MEMBER } } } },
    });
    expect(world.core.sends).toHaveLength(0);
  });

  it("凭证没绑着 AI、组员答负责人的、别的终端：都不许", async () => {
    const world = await rig([askEntry("e1", LEAD, true)]);
    const stranger: Identity = { kind: "standalone_agent", machineCode: "m1", agentId: AgentIdSchema.parse("m1:t8") };
    for (const [identity, bound] of [[LEAD_IDENTITY, null], [MEMBER_IDENTITY, MEMBER], [stranger, null]] as const) {
      expect(await world.service.answer(identity, { entryId: "e1", text: SECRET, received: true }, bound)).toMatchObject({ ok: false, code: "FORBIDDEN" });
    }
    expect(world.core.docSets).toHaveLength(0);
  });

  it("没有这一条、不是「要你定」：INVALID_INPUT", async () => {
    const world = await rig([askEntry("e1", LEAD, true, { kind: "stuck", ask: undefined })]);
    for (const entryId of ["e1", "e404"]) {
      expect(await world.service.answer(OWNER, { entryId, text: SECRET })).toMatchObject({ ok: false, code: "INVALID_INPUT", field: "entryId" });
    }
  });
});
