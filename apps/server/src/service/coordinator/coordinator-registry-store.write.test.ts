// #1427 登记的存取：排队、版本冲突、没变不写、断在写入前后。约定见 coordinator-registry-store-test-fixture.ts 开头。
import { expect, it } from "vitest";
import {
  candidateOf, LAUNCH,
  type CoordinatorRegistry, type CoordinatorWorld, type ReplacementAction,
} from "./replacement-machine-test-fixture.ts";
import {
  actionTypes, askToReplace, askToStart, HOLDER, message, nextTurn, openEmptyRig, openRig, OTHER_PROJECT, PROJECT, recordSteps,
  type ApplyResult, type Rig, type Step, type StoreEvent,
} from "./coordinator-registry-store-test-fixture.ts";

const NEXT = candidateOf("r1");
const TEXT = "先别换，等 #1427 的验收标准写完再说；\"满了\"这句话要让我看得懂。";
/** 新的起好了，旧的正闲着：这一下进到要接手单，后来的消息都要存着。 */
const NEXT_IS_UP: StoreEvent = { type: "candidate_started", replacementId: "r1", terminalId: NEXT, actual: LAUNCH, current: "idle" };
const sendTo = (to: string, id: string): object => ({ type: "send_message", to, id, text: TEXT });
const idsIn = ({ messages }: CoordinatorRegistry): readonly string[] => messages.map(({ id }) => id);

/** 从点「换新对接」到换成，旧的关掉，中间来了两条消息。 */
function replaceOnce(world: CoordinatorWorld): void {
  world.receive(TEXT);
  world.feed(askToReplace("r1"));
  world.reach("requesting_handoff");
  world.receive("换完以后先看 #1192 的回复。");
  world.settle();
}
async function openAtStartingNext(): Promise<Rig> {
  const rig = await openRig();
  await rig.actionsOf(askToReplace("r1"));
  expect(actionTypes(await rig.actionsOf({ type: "tick", current: "idle" }))).toEqual(["start_candidate"]);
  return rig;
}
const actionsIn = (result: ApplyResult): readonly ReplacementAction[] => ("actions" in result ? result.actions : []);

it("入口 · 从头换到成：每一步存下来的登记、交出来的动作都跟 #1290 算的一模一样", async () => {
  const rig = await openRig();
  const steps = await recordSteps(await rig.registry(), replaceOnce);
  expect(steps.at(-1)?.result.registry).toMatchObject({ replacement: null, current: { terminalId: NEXT, term: 2 }, messages: [] });
  for (const { event, now, result } of steps) {
    rig.clock.now = now;
    expect(await rig.apply(event)).toEqual({ outcome: "applied", actions: result.actions, refused: result.refused, dropEarlierActions: false });
    expect(await rig.registry()).toEqual(result.registry);
  }
});

it("两处同时写 · 两条消息：先成的留着，后成的重读重算，动作只按写成的那次交", async () => {
  const rig = await openRig();
  const [here, there] = [rig.store, rig.open()];
  const theirs: (readonly ReplacementAction[])[] = [];
  rig.docs.plan({ outcome: "answers", meanwhile: async () => { theirs.push(await rig.actionsOf(message("b", TEXT), there)); } });
  // 第一次算的时候队是空的，当场就要发；重算时前面已经有一条正在送。
  expect(await rig.actionsOf(message("a", TEXT), here)).toEqual([]);
  expect(theirs).toEqual([[sendTo(HOLDER, "b")]]);
  expect(idsIn(await rig.registry())).toEqual(["b", "a"]);
});

it("两处同时写 · 一处改阶段、一处收消息：两边的改动都在", async () => {
  const rig = await openAtStartingNext();
  const there = rig.open();
  rig.docs.plan({ outcome: "answers", meanwhile: () => rig.actionsOf(message("b", TEXT), there) });
  expect(await rig.actionsOf(NEXT_IS_UP)).toEqual([{ type: "ask_handoff", replacementId: "r1", terminalId: HOLDER }]);
  expect(await rig.registry()).toMatchObject({ replacement: { stage: "requesting_handoff" }, messages: [{ id: "b", sendingTo: HOLDER }] });
});

it.each([
  { order: "消息先到：归旧的", first: message("a", TEXT), second: NEXT_IS_UP, sent: [sendTo(HOLDER, "a")], sendingTo: HOLDER },
  { order: "改阶段先到：存着，不发", first: NEXT_IS_UP, second: message("a", TEXT), sent: [], sendingTo: null },
])("改阶段的同时进来一条消息 · $order，不会两边都有，也不会都没有", async ({ first, second, sent, sendingTo }) => {
  const rig = await openAtStartingNext();
  // 前一个的写还在路上，后一个就来了。
  rig.docs.plan({ outcome: "answers", meanwhile: nextTurn });
  const results = await rig.settle(Promise.all([rig.store.apply(PROJECT, first), rig.store.apply(PROJECT, second)]));
  const actions = results.flatMap(actionsIn);
  expect(actions.filter(({ type }) => type === "send_message")).toEqual(sent);
  expect(actionTypes(actions)).toContain("ask_handoff");
  expect(await rig.registry()).toMatchObject({ replacement: { stage: "requesting_handoff" }, messages: [{ id: "a", text: TEXT, sendingTo }] });
});

it("排队 · 前一个没做完，同一个项目后面的连读都不读；别的项目不等；放开以后按来的先后", async () => {
  const rig = await openRig();
  const gate = Promise.withResolvers<undefined>();
  rig.docs.plan({ outcome: "answers", meanwhile: () => gate.promise });
  const readsBefore = rig.docs.reads.length;
  const done: string[] = [];
  const submit = async (id: string): Promise<ApplyResult> => {
    const result = await rig.store.apply(PROJECT, message(id, TEXT));
    done.push(id);
    return result;
  };
  const all = Promise.all(["a", "b", "c"].map(submit));
  await nextTurn();
  expect(await rig.actionsOf(message("z", TEXT), rig.store, OTHER_PROJECT)).toEqual([sendTo(HOLDER, "z")]);
  expect(done).toEqual([]);
  expect(rig.docs.reads.slice(readsBefore).filter((name) => name === rig.docName())).toHaveLength(1);
  gate.resolve(undefined);
  expect((await rig.settle(all)).map(actionsIn)).toEqual([[sendTo(HOLDER, "a")], [], []]);
  expect(done).toEqual(["a", "b", "c"]);
  expect(idsIn(await rig.registry())).toEqual(["a", "b", "c"]);
});

it.each([
  { trouble: "读不到", spoil: (rig: Rig): void => { rig.docs.failingReads.set(rig.docName(), 1); }, first: { status: "fulfilled", value: { outcome: "unreachable" } } },
  { trouble: "一直冲突，抛错", spoil: (rig: Rig): void => { rig.docs.conflictingText = "写不进去的那条"; }, first: { status: "rejected" } },
])("排队 · 前一个$trouble，已经排在后面的照常做", async ({ spoil, first }) => {
  const rig = await openRig();
  spoil(rig);
  const applying = [message("a", "写不进去的那条"), message("b", TEXT), message("c", TEXT)].map((event) => rig.store.apply(PROJECT, event));
  const results = await rig.settle(Promise.allSettled(applying));
  expect(results).toMatchObject([
    first,
    { status: "fulfilled", value: { outcome: "applied", actions: [sendTo(HOLDER, "b")] } },
    { status: "fulfilled", value: { outcome: "applied", actions: [] } },
  ]);
  expect(idsIn(await rig.registry())).toEqual(["b", "c"]);
});

it("没变就不写 · 不认识的回话、重复的消息、被拒的请求：一次都不写", async () => {
  const rig = await openAtStartingNext();
  await rig.actionsOf(message("a", TEXT));
  const seen = rig.watch();
  const idle: readonly StoreEvent[] = [
    { type: "tick", current: "answering" }, { type: "delivery_failed", id: "nobody" }, { type: "credential_revoked", terminalId: "m1:nobody" },
    { type: "terminal_gone", terminalId: "m1:nobody" }, message("a", TEXT),
  ];
  for (const event of idle) expect(await rig.apply(event)).toEqual({ outcome: "applied", actions: [], refused: null, dropEarlierActions: false });
  expect(await rig.apply(askToStart("r2"))).toEqual({ outcome: "applied", actions: [], refused: "in_progress", dropEarlierActions: false });
  expect(seen.attempts()).toBe(0);
});

it("没变就不写 · 还没有登记时来一个不相干的事件：不凭空写一份出来", async () => {
  const rig = await openEmptyRig();
  expect(await rig.actionsOf({ type: "tick", current: "idle" })).toEqual([]);
  expect(rig.docs.writes).toEqual([]);
  expect(await rig.store.read(PROJECT)).toEqual({ state: "none" });
});

it("没变就不写 · 登记没变，该重试的动作照样交出来", async () => {
  const rig = await openRig();
  const steps = await recordSteps(await rig.registry(), (world) => {
    world.feed(askToReplace("r1"));
    world.reach("swapping");
  });
  await rig.replay(steps);
  await rig.actionsOf({ type: "tick", current: "idle" });
  const seen = rig.watch();
  expect(actionTypes(await rig.actionsOf({ type: "tick", current: "idle" })))
    .toEqual(["revoke_credential", "disconnect_wait", "switch_labels"]);
  expect(seen.attempts()).toBe(0);
});

/** 走到后台死掉为止；没死就走完。 */
async function replayUntilDeath(rig: Rig, steps: readonly Step[]): Promise<void> {
  for (const { event, now } of steps) {
    rig.clock.now = now;
    const applying = rig.store.apply(PROJECT, event);
    await nextTurn();
    if (rig.docs.dead) return;
    await rig.settle(applying);
  }
}

it("断在写入前后 · 每次写入的前、后各断一次：重新读到的是完整的前一版或后一版", async () => {
  const start = await openRig();
  const seed = start.docs.stored(start.docName()).value;
  const steps = await recordSteps(await start.registry(), replaceOnce);
  const versions: CoordinatorRegistry[] = [await start.registry()];
  for (const step of steps) {
    const seen = start.watch();
    await start.replay([step]);
    if (seen.landed() > 0) versions.push(await start.registry());
  }
  expect(versions.length).toBeGreaterThan(10);
  for (let write = 1; write < versions.length; write += 1) {
    for (const outcome of ["dies_before", "dies_after"] as const) {
      const rig = await openEmptyRig();
      rig.docs.plant(rig.docName(), seed);
      rig.docs.plan(...Array.from({ length: write - 1 }, () => ({ outcome: "answers" }) as const), { outcome });
      await replayUntilDeath(rig, steps);
      expect(rig.docs.dead).toBe(true);
      expect(rig.docs.names()).toEqual([rig.docName()]);
      expect(await rig.registry()).toEqual(versions[outcome === "dies_before" ? write - 1 : write]);
    }
  }
});
