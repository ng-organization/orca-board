// 占位（上报标签先到）和正式那句前后脚到时，巡检往外报什么：用 wait-all 等的一方、在线的对接各核一遍。
// 真的工作组服务 + 假 herdr-core，标签走事件、上报走服务入口；定时巡检、叫醒等待、wait-all 超时全由假时钟拨动，不真等。
// 听 wait-all 的用例里没有对接在线；听对接的用例里没人调 wait-all，只靠定时巡检推。
import { DEFAULT_ORCHESTRATION_LIMITS, ProjectIdSchema, ReportWorkGroupInputSchema, WaitAllWorkGroupsInputSchema, type Identity } from "@orca-board/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { wrapHerdrClientWithObserver } from "../service/work-group-report-labels.ts";
import { createWorkGroupService, type WorkGroupService } from "../service/work-group-service.ts";
import { FakeWorkGroupCore, toAddress } from "./work-groups-805-core-test-fixture.ts";
import { LEAD, PROJECT_ID, donePayload } from "./work-groups-805-test-fixture.ts";
import { reportLabels } from "./work-groups-queue-label-order-test-fixture.ts";

const OWNER: Identity = { kind: "owner" };
const MEMBER = "m1:t5";
const LIAISON = "m1:t9";
const PATROL_MS = 1_000;
/** 够在到点之前巡检好几轮。 */
const WAKE_DELAY_MS = 10_000;
const FORMAL = "formal-words";

const tearDowns: (() => Promise<void>)[] = [];

beforeEach(() => {
  // setImmediate 留着真的：settle 靠它让已经排上的 Promise 跑完。
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(async () => {
  while (tearDowns.length > 0) await tearDowns.pop()?.();
  vi.useRealTimers();
});

/** 假 herdr-core 全在内存里：让出几轮事件循环，后台手上的事就都做完了。 */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
}

async function advance(ms: number): Promise<void> {
  await settle();
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

interface Backend {
  readonly service: WorkGroupService;
  readonly stop: () => Promise<void>;
}

async function startBackend(core: FakeWorkGroupCore, dispatch: HerdrDispatchPort = core.dispatch): Promise<Backend> {
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const running: { service: WorkGroupService | null } = { service: null };
  const herdrClient = wrapHerdrClientWithObserver(core.client, () => (running.service === null ? null : {
    onSnapshot: (snapshot) => running.service?.handleHerdrSnapshot(snapshot) ?? Promise.resolve(),
    onEvent: (event) => running.service?.handleHerdrFactEvent(event) ?? Promise.resolve(),
  }));
  const boardService = createBoardService({
    herdrClient, store, logger, eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 1 }),
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined,
    },
    activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  const service = createWorkGroupService({
    herdrClient, herdrDispatch: dispatch, boardService, store, logger, configVersion: "a".repeat(64),
    supervisorLimits: { ...DEFAULT_ORCHESTRATION_LIMITS, supervisorIntervalSeconds: PATROL_MS / 1_000 }, reportLabelWakeDelayMs: WAKE_DELAY_MS,
  });
  running.service = service;
  await boardService.start();
  await settle();
  const stop = async (): Promise<void> => {
    service.close();
    await boardService.stop();
    core.detach();
    store.close();
  };
  return { service, stop };
}

/** 听巡检报什么的一方：`scan` 让后台再扫一轮，`heard` 是到现在为止听到的每一条上报，重启也不清。 */
interface Listener {
  readonly scan: () => Promise<void>;
  readonly heard: () => readonly string[];
}

class Scene {
  readonly core: FakeWorkGroupCore;
  readonly groupId: string;
  private backend: Backend;
  private readonly waited: string[] = [];

  constructor(core: FakeWorkGroupCore, groupId: string, backend: Backend) {
    this.core = core;
    this.groupId = groupId;
    this.backend = backend;
    tearDowns.push(() => this.backend.stop());
  }

  /** 调一次 wait-all；返回的函数把它等到底，听到的上报记进 `waited`。 */
  async startWaitAll(timeoutMs: number): Promise<() => Promise<void>> {
    const input = WaitAllWorkGroupsInputSchema.parse({ timeoutSeconds: timeoutMs / 1_000, includeMainAhead: false });
    const pending = this.backend.service.waitAllWorkGroups(OWNER, input);
    await settle();
    return async () => {
      await advance(timeoutMs);
      const result = await pending;
      if (!result.ok) throw new Error(`wait-all failed: ${result.code}`);
      this.waited.push(...result.output.notices.filter((notice) => notice.kind === "report").map((notice) => notice.summary));
    };
  }

  viaWaitAll(): Listener {
    return { scan: async () => { await (await this.startWaitAll(300))(); }, heard: () => this.waited };
  }

  viaLiaison(): Listener {
    return { scan: () => advance(PATROL_MS), heard: () => this.core.sendsTo(LIAISON).map((send) => send.text) };
  }

  async labelArrives(): Promise<void> {
    await this.core.setLabels(MEMBER, reportLabels("done", 1));
    await settle();
  }

  /** 组员发来第 1 号正式上报，返回收没收下。 */
  async report(payload: Readonly<Record<string, unknown>>): Promise<boolean> {
    const input = ReportWorkGroupInputSchema.parse({ groupId: this.groupId, from: MEMBER, seq: 1, report: payload });
    const result = await this.backend.service.reportWorkGroup(OWNER, input);
    await settle();
    return result.ok;
  }

  async reportFormally(): Promise<void> {
    expect(await this.report(donePayload(FORMAL)), "正式上报应当收下").toBe(true);
  }

  async restart(): Promise<void> {
    await this.backend.stop();
    this.backend = await startBackend(this.core);
  }

  markInboxRead(): void {
    const name = `oin-${this.groupId}`;
    const inbox = z.looseObject({ entries: z.array(z.looseObject({})) }).parse(this.core.readDoc(name).value);
    this.core.writeDocDirect(name, { ...inbox, entries: inbox.entries.map((entry) => ({ ...entry, read: true })) });
  }
}

interface SceneOptions {
  readonly liaisonOnline: boolean;
  readonly leadUnreachable?: boolean;
}

async function openScene({ liaisonOnline, leadUnreachable = false }: SceneOptions): Promise<Scene> {
  const core = new FakeWorkGroupCore("/tmp/work-formal-report");
  await core.addTerminal(LEAD, { "orca.role": "lead" });
  if (liaisonOnline) await core.addTerminal(LIAISON, { "orca.role": "liaison" });
  const dispatch: HerdrDispatchPort = {
    ...core.dispatch,
    sendToTerminal: (params) => (leadUnreachable && toAddress(params.terminal) === toAddress(LEAD)
      ? Promise.reject(new Error("lead terminal is gone")) : core.dispatch.sendToTerminal(params)),
  };
  const backend = await startBackend(core, dispatch);
  const started = await backend.service.startWorkGroup(OWNER, { projectId: ProjectIdSchema.parse(PROJECT_ID), issueNumber: 1372, leadTerminalId: LEAD });
  if (!started.ok) throw new Error(`could not start the group: ${started.code}`);
  const { groupId } = started.output.workGroup;
  await core.addTerminal(MEMBER, { group: groupId, "orca.role": "worker" });
  await settle();
  return new Scene(core, groupId, backend);
}

async function scanTimes(listener: Listener, times: number): Promise<void> {
  for (let round = 0; round < times; round += 1) await listener.scan();
}

function formalOnes(listener: Listener): readonly string[] {
  return listener.heard().filter((text) => text.includes(FORMAL));
}

function placeholders(listener: Listener): readonly string[] {
  return listener.heard().filter((text) => !text.includes(FORMAL));
}

it("#1372 第1条：占位先到、巡检扫过一遍、正式那句再到，反复调 wait-all 的一方拿得到正式那句", async () => {
  const scene = await openScene({ liaisonOnline: false });
  const listener = scene.viaWaitAll();
  await scene.labelArrives();
  await listener.scan();
  await scene.reportFormally();
  await scanTimes(listener, 3);
  expect(formalOnes(listener), `wait-all 一共拿到 ${JSON.stringify(listener.heard())}`).toHaveLength(1);
});

it("#1372 第1条：一次 wait-all 一直挂着，占位、定时巡检、正式那句依次来，等的一方拿得到正式那句", async () => {
  const scene = await openScene({ liaisonOnline: false });
  const listener = scene.viaWaitAll();
  const finishWait = await scene.startWaitAll(PATROL_MS * 4);
  await scene.labelArrives();
  await advance(PATROL_MS);
  await scene.reportFormally();
  await finishWait();
  await listener.scan();
  expect(formalOnes(listener), `wait-all 一共拿到 ${JSON.stringify(listener.heard())}`).toHaveLength(1);
});

it("#1372 第2条：占位先到、定时巡检扫过一遍、正式那句再到，对接收到的推送里有正式那句", async () => {
  const scene = await openScene({ liaisonOnline: true });
  const listener = scene.viaLiaison();
  await scene.labelArrives();
  await listener.scan();
  await scene.reportFormally();
  await scanTimes(listener, 3);
  expect(formalOnes(listener), `对接一共收到 ${JSON.stringify(listener.heard())}`).toHaveLength(1);
});

const PATHS = [
  { path: "wait-all", liaisonOnline: false, listen: (scene: Scene) => scene.viaWaitAll() },
  { path: "对接推送", liaisonOnline: true, listen: (scene: Scene) => scene.viaLiaison() },
];

describe.each(PATHS)("占位该不该报，经$path", ({ liaisonOnline, listen }) => {
  it("#1372 第3条：占位已经报过，正式那句才到，再报一次正式的，只报一次", async () => {
    const scene = await openScene({ liaisonOnline });
    const listener = listen(scene);
    await scene.labelArrives();
    await advance(WAKE_DELAY_MS);
    await listener.scan();
    expect(placeholders(listener), "前提：占位已经报过").toHaveLength(1);
    await scene.reportFormally();
    await scanTimes(listener, 4);
    expect(formalOnes(listener), `一共听到 ${JSON.stringify(listener.heard())}`).toHaveLength(1);
    expect(placeholders(listener), "占位不再跟着报第二次").toHaveLength(1);
  });

  it("#1372 第4条：只有标签，还没到该叫醒负责人的时候，扫几遍都先不报", async () => {
    const scene = await openScene({ liaisonOnline });
    const listener = listen(scene);
    await scene.labelArrives();
    await scanTimes(listener, 3);
    expect(listener.heard()).toEqual([]);
  });

  it.each([
    { why: "负责人叫得醒", leadUnreachable: false },
    { why: "负责人终端已经不在、叫不醒", leadUnreachable: true },
  ])("#1372 第4条：只有标签、请求一直没来（$why），到点以后占位照旧报一次，只报一次", async ({ leadUnreachable }) => {
    const scene = await openScene({ liaisonOnline, leadUnreachable });
    const listener = listen(scene);
    await scene.labelArrives();
    await listener.scan();
    await advance(WAKE_DELAY_MS);
    await scanTimes(listener, 4);
    expect(listener.heard()).toHaveLength(1);
  });

  it("#1372 第4条：只有标签、还在等的时候后台重启，重启后到点占位照旧报一次", async () => {
    const scene = await openScene({ liaisonOnline });
    const listener = listen(scene);
    await scene.labelArrives();
    await scene.restart();
    await advance(WAKE_DELAY_MS);
    await scanTimes(listener, 4);
    expect(listener.heard()).toHaveLength(1);
  });
});

describe.each(PATHS)("正式那句报几次，经$path", ({ liaisonOnline, listen }) => {
  it("#1372 第5条：同一句正式的扫多遍、同一次请求又发一遍，只报一次", async () => {
    const scene = await openScene({ liaisonOnline });
    const listener = listen(scene);
    await scene.labelArrives();
    await scene.reportFormally();
    await scanTimes(listener, 3);
    await scene.reportFormally();
    await advance(WAKE_DELAY_MS);
    await scanTimes(listener, 3);
    expect(listener.heard()).toEqual([expect.stringContaining(FORMAL)]);
  });

  it("#1372 第5条：正式的报过、收件箱里标成已读，后台重启后再扫也不再报", async () => {
    const scene = await openScene({ liaisonOnline });
    const listener = listen(scene);
    await scene.reportFormally();
    await scanTimes(listener, 2);
    scene.markInboxRead();
    await scene.restart();
    await advance(WAKE_DELAY_MS);
    await scanTimes(listener, 3);
    expect(listener.heard()).toEqual([expect.stringContaining(FORMAL)]);
  });

  it.each([
    { when: "巡检扫过占位、还没到点就被拒", beforeRefusalMs: 0 },
    { when: "到点报过占位以后才被拒", beforeRefusalMs: WAKE_DELAY_MS },
  ])("#1372 第6条：$when，用同一个序号改对重报，重报那句报得出来，只报一次", async ({ beforeRefusalMs }) => {
    const scene = await openScene({ liaisonOnline });
    const listener = listen(scene);
    await scene.labelArrives();
    await advance(beforeRefusalMs);
    await listener.scan();
    expect(await scene.report({ ...donePayload("wrong-issue"), issueNumber: 999 }), "单号不对的应当被拒").toBe(false);
    await scene.labelArrives();
    await scene.reportFormally();
    await scanTimes(listener, 4);
    expect(formalOnes(listener), `一共听到 ${JSON.stringify(listener.heard())}`).toHaveLength(1);
  });
});
