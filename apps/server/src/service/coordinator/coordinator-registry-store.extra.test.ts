// #1427 登记的存取，验收测试没点名的地方。约定见 coordinator-registry-store-test-fixture.ts 开头。
import { expect, it } from "vitest";
import {
  actionTypes, askToReplace, HOLDER, message, nextTurn, openRig, PROJECT, recordSteps,
  type CoordinatorRegistryStore, type Rig, type StoreEvent,
} from "./coordinator-registry-store-test-fixture.ts";
import { candidateOf } from "./replacement-machine-test-fixture.ts";

const NEXT = candidateOf("r1");
const TEXT = "这句话只许送到一次。";
const SENT = { type: "send_message", to: HOLDER, id: "a", text: TEXT };

interface Observed {
  readonly store: CoordinatorRegistryStore;
  readonly logged: string[];
  readonly slept: number[];
}
/** 同一个假核心上再开一个后台，记下它写了哪些日志、每次等多久。 */
function observe(rig: Rig): Observed {
  const [logged, slept]: [string[], number[]] = [[], []];
  let ids = 0;
  // 夹具的约定里没有日志这一格，所以先放进变量再传。
  const deps = {
    herdrClient: rig.docs.client,
    herdrDispatch: rig.docs.dispatch,
    now: (): number => rig.clock.now,
    sleep: (ms: number): Promise<void> => {
      slept.push(ms);
      return rig.clock.sleep(ms);
    },
    randomId: (): string => `observed-${String((ids += 1))}`,
    logger: { warn: (event: string): void => { logged.push(event); } },
  };
  return { store: rig.modules.createCoordinatorRegistryStore(deps), logged, slept };
}
/** 登记停在转正前一步，返回会转正的那个事件。 */
async function openBeforePromotion(): Promise<{ readonly rig: Rig; readonly promoting: StoreEvent }> {
  const rig = await openRig();
  const steps = await recordSteps(await rig.registry(), (world) => {
    world.feed(askToReplace("r1"));
    world.reach("swapping");
  });
  await rig.replay(steps.slice(0, -1));
  const last = steps.at(-1);
  if (last === undefined) throw new Error("nothing was recorded");
  rig.clock.now = last.now;
  return { rig, promoting: last.event };
}
/** 那次写成了却报错，重读之前先断一下，断着的时候别处又存进来一条消息。 */
async function overtake(
  rig: Rig, store: CoordinatorRegistryStore, event: StoreEvent,
  { lost = [], theirs = [message("theirs", "别处来的")] }: { readonly lost?: readonly { readonly outcome: "never_lands" }[]; readonly theirs?: readonly StoreEvent[] } = {},
): Promise<Awaited<ReturnType<typeof store.apply>>> {
  rig.docs.plan(...lost, { outcome: "lands_then_fails", meanwhile: () => { rig.docs.failingReads.set(rig.docName(), Infinity); return nextTurn(); } });
  const applying = store.apply(PROJECT, event);
  for (let turn = 0; turn < 5; turn += 1) await nextTurn();
  rig.docs.failingReads.clear();
  const there = rig.open();
  for (const other of theirs) await rig.actionsOf(other, there);
  return rig.settle(applying);
}

it("写成了却报错，重读之前又被别人盖上一份 · 普通的事件：不重复写，记一行日志", async () => {
  const rig = await openRig();
  const { store, logged } = observe(rig);
  expect(await overtake(rig, store, message("a", TEXT))).toEqual({ outcome: "applied", actions: [], refused: null, dropEarlierActions: false });
  expect(logged.filter((event) => event === "coordinator_registry_write_overtaken")).toHaveLength(1);
  expect((await rig.registry()).messages.map(({ id }) => id)).toEqual(["a", "theirs"]);
});

it("写成了却报错，重读之前又被别人盖上一份 · 转正：认得出已经转正，接着往前走，要做的事一件不少", async () => {
  const { rig, promoting } = await openBeforePromotion();
  const { store, logged } = observe(rig);
  const result = await overtake(rig, store, promoting);
  expect(result).toMatchObject({ outcome: "applied", dropEarlierActions: true });
  expect(actionTypes("actions" in result ? result.actions : [])).toEqual(expect.arrayContaining(["revoke_credential", "disconnect_wait", "switch_labels"]));
  expect(await rig.registry()).toMatchObject({ current: { terminalId: NEXT, term: 2 }, replacement: { stage: "swapping" }, lastFailure: null });
  expect(logged).not.toContain("coordinator_registry_write_overtaken");
});

it("没变就不写的平常事件 · 不记日志", async () => {
  const rig = await openRig();
  const { store, logged } = observe(rig);
  await rig.settle(store.apply(PROJECT, { type: "delivery_failed", id: "nobody" }));
  expect(logged).toEqual([]);
});

it("转正撞上版本冲突 · 是确定没写成，不是说不清：重算后照样转正，不退回", async () => {
  const { rig, promoting } = await openBeforePromotion();
  const there = rig.open();
  rig.docs.plan({ outcome: "answers", meanwhile: () => rig.actionsOf(message("a", TEXT), there) });
  expect(await rig.apply(promoting)).toMatchObject({ outcome: "applied", dropEarlierActions: false });
  expect(await rig.registry()).toMatchObject({ current: { terminalId: NEXT, term: 2 }, messages: [{ id: "a" }], lastFailure: null });
});

it("转正撞上版本冲突，接着读不到 · 确定什么都没写：照实说连不上，不一直等，也不退回", async () => {
  const { rig, promoting } = await openBeforePromotion();
  const there = rig.open();
  rig.docs.plan({ outcome: "answers", meanwhile: async () => {
    await rig.actionsOf(message("a", TEXT), there);
    rig.docs.failingReads.set(rig.docName(), 1);
  } });
  expect(await rig.apply(promoting)).toEqual({ outcome: "unreachable" });
  expect(await rig.registry()).toMatchObject({ current: { terminalId: HOLDER }, replacement: { stage: "verifying_takeover" } });
});

it("写报错以后一直冲突 · 没认出那次写之前不许抛错走人，动作最后交出来一次", async () => {
  const rig = await openRig();
  // 第一次说不清，从第二次起全是冲突。
  rig.docs.plan({ outcome: "never_lands" }, { outcome: "answers", meanwhile: () => { rig.docs.conflictingText = TEXT; return nextTurn(); } });
  const applying = rig.store.apply(PROJECT, message("a", TEXT));
  let settled = false;
  const mark = (): void => { settled = true; };
  void applying.then(mark, mark);
  for (let round = 0; round < 20; round += 1) {
    await nextTurn();
    rig.clock.wakeNext();
  }
  expect(settled).toBe(false);
  rig.docs.conflictingText = null;
  expect(await rig.settle(applying)).toMatchObject({ outcome: "applied", actions: [SENT] });
});

it("读得到、写一直报错 · 第一次马上重读，往后越隔越久，封顶以后照旧试，恢复了就写成", async () => {
  const rig = await openRig();
  const { store, slept } = observe(rig);
  const seen = rig.watch();
  rig.docs.plan(...Array.from({ length: 12 }, () => ({ outcome: "never_lands" }) as const));
  expect(await rig.settle(store.apply(PROJECT, message("a", TEXT)))).toMatchObject({ outcome: "applied", actions: [SENT] });
  expect([seen.attempts(), seen.landed(), slept.length]).toEqual([13, 1, 11]);
  expect(slept[0]).toBeGreaterThan(0);
  expect(slept).toEqual([...slept].sort((a, b) => a - b));
  expect(new Set(slept).size).toBeGreaterThan(3);
  expect(slept.at(-1)).toBe(slept.at(-2));
});

it("存进去就再也读不回来的登记 · 不写，抛错；原来的登记照样能用，后面的不受影响", async () => {
  const rig = await openRig();
  const seen = rig.watch();
  await expect(rig.settle(rig.store.apply(PROJECT, message("", TEXT)))).rejects.toThrow();
  expect([seen.attempts(), seen.untouched()]).toEqual([0, true]);
  expect(await rig.actionsOf(message("a", TEXT))).toEqual([SENT]);
});

it("处理过的编号 · 已经超过 1000 个，来的事件什么都没改：不为了裁它单写一次", async () => {
  const rig = await openRig();
  const others = Array.from(Array.from({ length: 1_200 }).keys(), (index) => `old-${String(index)}`);
  rig.editStored((registry) => ({ ...registry, processedIds: { reports: [], others } }));
  const seen = rig.watch();
  expect(await rig.actionsOf({ type: "delivery_failed", id: "nobody" })).toEqual([]);
  expect(seen.attempts()).toBe(0);
});

/** 核对都过了，只等旧的把这一轮说完；这时旧的死了，这一下就会转正。 */
async function openBeforeDeath(): Promise<{ readonly rig: Rig; readonly death: StoreEvent }> {
  const rig = await openRig();
  const steps = await recordSteps(await rig.registry(), (world) => {
    world.feed(askToReplace("r1"));
    world.reach("verifying_takeover");
    world.runPending();
    world.die(HOLDER);
  });
  expect(steps.at(-1)?.result.registry).toMatchObject({ current: { terminalId: NEXT }, replacement: { stage: "swapping" } });
  await rig.replay(steps.slice(0, -1));
  rig.clock.now = steps.at(-1)?.now ?? rig.clock.now;
  return { rig, death: { type: "terminal_gone", terminalId: HOLDER } };
}
const pushesIn = (result: Awaited<ReturnType<CoordinatorRegistryStore["apply"]>>): readonly unknown[] =>
  ("actions" in result ? result.actions : []).flatMap((action) => (action.type === "push" ? [action.code] : []));
const ROLLED_BACK_AND_DEAD = {
  current: { terminalId: HOLDER, term: 1, gone: true }, replacement: { stage: "rolling_back" }, lastFailure: { code: "promotion_not_written" },
};

it.each([
  { how: "退回一次就写成", plans: ["never_lands"] },
  { how: "退回那次写也报错，再写才成", plans: ["never_lands", "never_lands", "never_lands"] },
  { how: "退回那次写报错，其实写成了", plans: ["never_lands", "lands_then_fails"] },
] as const)("旧的死了才转正，转正没写成 · $how：退回，也记得它死了，「没有对接」只报一次", async ({ plans }) => {
  const { rig, death } = await openBeforeDeath();
  rig.docs.plan(...plans.map((outcome) => ({ outcome })));
  const result = await rig.apply(death);
  expect(result).toMatchObject({ outcome: "applied", dropEarlierActions: true });
  expect(actionTypes("actions" in result ? result.actions : [])).toContain("close_candidate");
  expect(pushesIn(result)).toEqual(["replacement_failed", "no_coordinator"]);
  expect(await rig.registry()).toMatchObject(ROLLED_BACK_AND_DEAD);
  // 外面又报一遍同一次死亡：什么都不变，也不再推。
  const seen = rig.watch();
  expect(pushesIn(await rig.apply(death))).toEqual([]);
  expect(seen.attempts()).toBe(0);
});

it("旧的死了才转正，转正没写成 · 接着读不到：死讯留着，恢复以后照样记上", async () => {
  const { rig, death } = await openBeforeDeath();
  rig.docs.plan({ outcome: "never_lands", meanwhile: () => { rig.docs.failingReads.set(rig.docName(), 6); return nextTurn(); } });
  expect(pushesIn(await rig.apply(death))).toEqual(["replacement_failed", "no_coordinator"]);
  expect(await rig.registry()).toMatchObject(ROLLED_BACK_AND_DEAD);
});

it("旧的死了才转正，转正没写成 · 别处已经记过它死了：不再报第二次", async () => {
  const { rig, death } = await openBeforeDeath();
  const markDead = (): Promise<void> => {
    rig.editStored((registry) => ({ ...registry, current: { terminalId: HOLDER, accountId: "account-b", term: 1, gone: true } }));
    return nextTurn();
  };
  rig.docs.plan({ outcome: "never_lands", meanwhile: markDead });
  expect(pushesIn(await rig.apply(death))).toEqual(["replacement_failed", "no_coordinator"]);
  expect(await rig.registry()).toMatchObject(ROLLED_BACK_AND_DEAD);
});

it("旧的死了才转正，其实写成了、又被别人盖上一份 · 已经是新的当对接：不把死讯算到新的头上", async () => {
  const { rig, death } = await openBeforeDeath();
  const { store } = observe(rig);
  const result = await overtake(rig, store, death);
  expect(result).toMatchObject({ outcome: "applied", dropEarlierActions: true });
  expect(pushesIn(result)).toEqual([]);
  expect(await rig.registry()).toMatchObject({ current: { terminalId: NEXT, term: 2, gone: false }, lastFailure: null });
});

it("别的事件触发的转正没写成 · 只退回，旧的照常当对接，不报「没有对接」", async () => {
  const { rig, promoting } = await openBeforePromotion();
  expect(promoting.type).not.toBe("terminal_gone");
  rig.docs.plan({ outcome: "never_lands" });
  expect(pushesIn(await rig.apply(promoting))).toEqual(["replacement_failed"]);
  expect(await rig.registry()).toMatchObject({ current: { terminalId: HOLDER, gone: false }, replacement: { stage: "rolling_back" } });
});

/** 转正那次没落地；退回那次写成了却报错，重读之前别处又写过。 */
const LOST_PROMOTION = [{ outcome: "never_lands" }] as const;
it.each([
  { how: "别处只收了一条消息", open: openBeforePromotion, theirs: [message("theirs", "别处来的")] },
  { how: "别处已经把退回做完了", open: openBeforePromotion, theirs: [{ type: "candidate_closed", replacementId: "r1" }] },
  {
    how: "旧的死了才转正的那种", theirs: [message("theirs", "别处来的")],
    open: async () => {
      const { rig, death } = await openBeforeDeath();
      return { rig, promoting: death };
    },
  },
] as const)("退回那次写成了却又被盖上 · $how：推送丢了认得出，记一行日志", async ({ open, theirs }) => {
  const { rig, promoting } = await open();
  const { store, logged } = observe(rig);
  const result = await overtake(rig, store, promoting, { lost: LOST_PROMOTION, theirs });
  expect(pushesIn(result)).toEqual([]);
  expect(await rig.registry()).toMatchObject({ current: { terminalId: HOLDER }, lastFailure: { code: "promotion_not_written" } });
  expect(logged.filter((event) => event === "coordinator_registry_write_overtaken")).toHaveLength(1);
});

it("转正写成了却报错，别处接着把换新做完了 · 什么都没丢，不记那一行", async () => {
  const { rig, promoting } = await openBeforePromotion();
  const { store, logged } = observe(rig);
  await overtake(rig, store, promoting, { theirs: [
    { type: "credential_revoked", terminalId: HOLDER }, { type: "wait_disconnected", terminalId: HOLDER }, { type: "labels_switched", replacementId: "r1" },
  ] });
  expect(await rig.registry()).toMatchObject({ current: { terminalId: NEXT, term: 2 }, replacement: null });
  expect(logged).not.toContain("coordinator_registry_write_overtaken");
});
