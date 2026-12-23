// 并发名额：全在一份 orca-slots 文档里，按作用域各自排队；在线的持有者退出就收回，设备离线的只能强制放。
import type { AcquireSlotOutput } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { FakeWorkGroupCore } from "../testing/work-group-core-test-fixture.ts";
import {
  OWNER, PROJECT, SETTLE, closeMemoryWorkGroups, memoryCore, output, startMemoryWorkGroups, type MemoryWorkGroups,
} from "../testing/work-group-memory-service-test-fixture.ts";

afterEach(closeMemoryWorkGroups);

const SLOTS_DOC = "orca-slots";
const PROJECT_SCOPE = `project:${PROJECT}`;
const REMOTE_APP = "resource:box2-core-id:gemini_app";

interface SlotView {
  readonly holders: readonly string[];
  readonly queue: readonly string[];
}

async function acquire(wg: MemoryWorkGroups, scope: string, holder: string, limit?: number): Promise<AcquireSlotOutput> {
  return output(await wg.service.acquireSlot(OWNER, { scope, holder, ...(limit !== undefined ? { limit } : {}) }));
}

/** 作用域 `scope` 的持有者与排队者，照先后；作用域不在时为空。 */
async function slotView(wg: MemoryWorkGroups, scope: string): Promise<SlotView> {
  const slot = output(await wg.service.listSlots(OWNER)).slots.find((s) => s.scope === scope);
  return { holders: slot?.holders.map((h) => h.holder) ?? [], queue: slot?.queue.map((q) => q.holder) ?? [] };
}

/** `holder` 此刻是不是标着「设备离线还占着」。 */
async function offlineOccupied(wg: MemoryWorkGroups, holder: string): Promise<boolean | undefined> {
  return output(await wg.service.listSlots(OWNER)).slots.flatMap((s) => s.holders).find((h) => h.holder === holder)?.offlineOccupied;
}

/** 照假核心现在的样子推一份重连快照，等服务对完账才返回。 */
async function reconcileNow(wg: MemoryWorkGroups, client: HerdrClientPort): Promise<void> {
  const { terminals, machines } = await client.listTerminals(true);
  await wg.service.handleHerdrSnapshot({ source: "reconnect", seq: 99, terminals, machines });
}

it("project: 和 resource: 两种作用域互不影响；满了按先来后到排队，释放时队首补上", async () => {
  const core = await memoryCore("m1:t11", "m1:t12", "m1:t13", "m1:t14", "m1:t15");
  const wg = await startMemoryWorkGroups(core);
  for (const holder of ["m1:t11", "m1:t12", "m1:t13", "m1:t14"]) await acquire(wg, PROJECT_SCOPE, holder, 2);
  await acquire(wg, REMOTE_APP, "m1:t11");
  await acquire(wg, REMOTE_APP, "m1:t15");
  expect(await slotView(wg, PROJECT_SCOPE)).toEqual({ holders: ["m1:t11", "m1:t12"], queue: ["m1:t13", "m1:t14"] });
  expect(await slotView(wg, REMOTE_APP)).toEqual({ holders: ["m1:t11"], queue: ["m1:t15"] });

  expect(output(await wg.service.releaseSlot(OWNER, { scope: PROJECT_SCOPE, holder: "m1:t11" }))).toMatchObject({ released: true, promotedHolders: ["m1:t13"] });
  expect(await slotView(wg, PROJECT_SCOPE)).toEqual({ holders: ["m1:t12", "m1:t13"], queue: ["m1:t14"] });
  expect(await slotView(wg, REMOTE_APP)).toEqual({ holders: ["m1:t11"], queue: ["m1:t15"] });
  output(await wg.service.releaseSlot(OWNER, { scope: REMOTE_APP, holder: "m1:t11" }));
  expect(await slotView(wg, REMOTE_APP)).toEqual({ holders: ["m1:t15"], queue: [] });

  expect([...new Set(core.docSets.map((rec) => rec.name))], "名额只写这一份文档").toEqual([SLOTS_DOC]);
});

it("上限没写就是 1：几个终端同时申请同一个独占资源，只给一个，其余排队", async () => {
  const holders = ["m1:t51", "m1:t52", "m1:t53"];
  const wg = await startMemoryWorkGroups(await memoryCore(...holders));
  const results = await Promise.all(holders.map((holder) => acquire(wg, REMOTE_APP, holder)));
  expect(results.map((r) => r.position).sort()).toEqual([0, 1, 2]);
  const view = await slotView(wg, REMOTE_APP);
  expect(view.holders).toHaveLength(1);
  expect([...view.holders, ...view.queue].sort()).toEqual(holders);
});

it("把上限调大时，排队的立刻按先来后到补上", async () => {
  const wg = await startMemoryWorkGroups(await memoryCore("m1:t2", "m1:t3"));
  await acquire(wg, "resource:m1:gpu", "m1:t1", 1);
  await acquire(wg, "resource:m1:gpu", "m1:t2");
  await acquire(wg, "resource:m1:gpu", "m1:t3");
  await acquire(wg, "resource:m1:gpu", "m1:t1", 2);
  expect(await slotView(wg, "resource:m1:gpu")).toEqual({ holders: ["m1:t1", "m1:t2"], queue: ["m1:t3"] });
});

it("持有者在主控机上退出、或在连着的设备上已不在终端列表时，名额自动收回，队首补上", async () => {
  const core = await memoryCore("m1:t21", "m2:t22", "m1:t23", "m1:t24");
  const wg = await startMemoryWorkGroups(core);
  const localApp = "resource:m1:gemini_app";
  await acquire(wg, localApp, "m1:t21");
  await acquire(wg, localApp, "m1:t23");
  await acquire(wg, REMOTE_APP, "m2:t22");
  await acquire(wg, REMOTE_APP, "m1:t24");
  expect(await slotView(wg, localApp)).toEqual({ holders: ["m1:t21"], queue: ["m1:t23"] });
  expect(await slotView(wg, REMOTE_APP)).toEqual({ holders: ["m2:t22"], queue: ["m1:t24"] });

  await core.finish("m1:t21");
  await vi.waitFor(async () => { expect(await slotView(wg, localApp)).toEqual({ holders: ["m1:t23"], queue: [] }); }, SETTLE);
  await core.drop("m2:t22");
  await vi.waitFor(async () => { expect(await slotView(wg, REMOTE_APP)).toEqual({ holders: ["m1:t24"], queue: [] }); }, SETTLE);
  expect(await slotView(wg, localApp)).toEqual({ holders: ["m1:t23"], queue: [] });

  await core.finish("m1:t23");
  await core.finish("m1:t24");
  await vi.waitFor(async () => { expect(output(await wg.service.listSlots(OWNER)).slots, "没人占的作用域不再列出").toEqual([]); }, SETTLE);
});

it.each(["unreachable", "connecting", "needs_login"] as const)(
  "持有者的设备 %s 时不自动收回，标 offlineOccupied；不带 force 放不掉，带 force 才放并让队首补上",
  async (state) => {
    const core = await memoryCore("m2:t31", "m1:t32");
    const wg = await startMemoryWorkGroups(core);
    await acquire(wg, REMOTE_APP, "m2:t31");
    await acquire(wg, REMOTE_APP, "m1:t32");
    expect(await offlineOccupied(wg, "m2:t31")).toBe(false);

    await core.setRemoteState(state);
    await reconcileNow(wg, core.client);
    expect(await offlineOccupied(wg, "m2:t31")).toBe(true);
    expect(await slotView(wg, REMOTE_APP)).toEqual({ holders: ["m2:t31"], queue: ["m1:t32"] });

    const release = { scope: REMOTE_APP, holder: "m2:t31" };
    expect(await wg.service.releaseSlot(OWNER, release)).toEqual({ ok: false, code: "INVALID_INPUT", field: "force" });
    expect((await slotView(wg, REMOTE_APP)).holders).toEqual(["m2:t31"]);
    expect(output(await wg.service.releaseSlot(OWNER, { ...release, force: true }))).toMatchObject({ released: true, promotedHolders: ["m1:t32"] });
    expect(await slotView(wg, REMOTE_APP)).toEqual({ holders: ["m1:t32"], queue: [] });
  },
);

it("看板缓存里设备还连着、这次终端列表却没列到它：不当成退出，名额不收回", async () => {
  const core = await memoryCore("m2:t10", "m1:t11");
  let omitRemote = false;
  let listCalls = 0;
  const client: HerdrClientPort = {
    ...core.client,
    listTerminals: async (all) => {
      listCalls += 1;
      const listed = await core.client.listTerminals(all);
      if (!omitRemote) return listed;
      return { terminals: listed.terminals.filter((t) => !t.address.startsWith("box2/")), hidden_finished: 0, machines: [] };
    },
  };
  const wg = await startMemoryWorkGroups(core, { ports: { client, dispatch: core.dispatch } });
  await acquire(wg, REMOTE_APP, "m2:t10");
  await acquire(wg, REMOTE_APP, "m1:t11");

  omitRemote = true;
  const callsBefore = listCalls;
  await wg.service.handleHerdrSnapshot({ source: "reconnect", seq: 99, terminals: [], machines: await core.client.listMachines() });

  expect(listCalls).toBe(callsBefore + 1);
  expect(wg.boardService.listMachineStates()).toMatchObject([{ machineCode: "m2", state: "connected" }]);
  expect(await slotView(wg, REMOTE_APP)).toEqual({ holders: ["m2:t10"], queue: ["m1:t11"] });
});

/** app-a 已占好，再让 `holder` 去占 `scope`；`prepare` 在两步之间摆好冲突。 */
async function acquireAfter(core: FakeWorkGroupCore, wg: MemoryWorkGroups, prepare: () => void, scope: string, holder: string) {
  prepare();
  const before = core.setDocCount(SLOTS_DOC);
  const result = await wg.service.acquireSlot(OWNER, { scope, holder });
  return { result, outcomes: core.docSets.filter((rec) => rec.name === SLOTS_DOC).slice(before).map((rec) => rec.outcome) };
}

it("orca-slots 写入撞上冲突时重读再写，保住别人刚抢到的名额", async () => {
  const core = await memoryCore("m1:t41", "m1:t42", "m1:t43");
  const wg = await startMemoryWorkGroups(core);
  await acquire(wg, "resource:m1:app-a", "m1:t41");
  const onlyA = core.readDoc(SLOTS_DOC).value;
  await acquire(wg, "resource:m1:app-b", "m1:t42");
  const withB = core.readDoc(SLOTS_DOC).value;

  // 文档回到只有 app-a；后台下一次写时，另一个写入方抢先把 app-b 的占用写回去。
  const { result, outcomes } = await acquireAfter(core, wg, () => {
    core.writeDocDirect(SLOTS_DOC, onlyA);
    core.injectConcurrentWrite(SLOTS_DOC, () => withB);
  }, "resource:m1:app-c", "m1:t43");

  expect(output(result).status).toBe("acquired");
  expect(outcomes).toEqual(["conflict", "ok"]);
  for (const [scope, holder] of [["app-a", "m1:t41"], ["app-b", "m1:t42"], ["app-c", "m1:t43"]] as const) {
    expect(await slotView(wg, `resource:m1:${scope}`)).toEqual({ holders: [holder], queue: [] });
  }
});

it("orca-slots 一直冲突时重试几次就报错，文档内容不变", async () => {
  const core = await memoryCore("m1:t61", "m1:t62");
  const wg = await startMemoryWorkGroups(core);
  await acquire(wg, "resource:m1:app-d", "m1:t61");
  const settled = core.readDoc(SLOTS_DOC).value;

  const { result, outcomes } = await acquireAfter(core, wg, () => { core.conflictForever(SLOTS_DOC); }, "resource:m1:app-e", "m1:t62");

  expect(result).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
  expect(outcomes.length, "冲突后要重试").toBeGreaterThan(1);
  expect(outcomes.length, "重试有上限").toBeLessThanOrEqual(20);
  expect(core.readDoc(SLOTS_DOC).value).toEqual(settled);
});
