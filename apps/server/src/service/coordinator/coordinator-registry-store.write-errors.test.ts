// #1427 写报错不等于没写成：先重读再判断。约定见 coordinator-registry-store-test-fixture.ts 开头。
import { expect, it } from "vitest";
import {
  candidateOf, emptyRegistry, type ReplacementAction,
} from "./replacement-machine-test-fixture.ts";
import {
  actionTypes, askToReplace, askToStart, HOLDER, message, nextTurn, openEmptyRig, openRig, OTHER_PROJECT, PROJECT, recordSteps,
  type Rig, type StoreEvent,
} from "./coordinator-registry-store-test-fixture.ts";

const TEXT = "看板上那句「换好后交给新对接」是什么意思？说人话。";
const NEXT = candidateOf("r1");
const sendTo = (to: string, id: string, text = TEXT): object => ({ type: "send_message", to, id, text });
const applied = (actions: readonly unknown[]): object => ({ outcome: "applied", actions, refused: null, dropEarlierActions: false });

it("写成了但返回超时 · 认得出已经写成：不再写第二遍，动作交出来一次", async () => {
  const rig = await openRig();
  const seen = rig.watch();
  rig.docs.plan({ outcome: "lands_then_fails" });
  expect(await rig.apply(message("a", TEXT))).toEqual(applied([sendTo(HOLDER, "a")]));
  expect([seen.attempts(), seen.landed()]).toEqual([1, 1]);
  expect((await rig.registry()).messages).toEqual([{ id: "a", text: TEXT, sendingTo: HOLDER }]);
});

it("没写成就超时 · 重算后写成，动作也只有一次", async () => {
  const rig = await openRig();
  const seen = rig.watch();
  rig.docs.plan({ outcome: "never_lands" }, { outcome: "never_lands" });
  expect(await rig.apply(message("a", TEXT))).toEqual(applied([sendTo(HOLDER, "a")]));
  expect([seen.attempts(), seen.landed()]).toEqual([3, 1]);
  expect((await rig.registry()).messages).toEqual([{ id: "a", text: TEXT, sendingTo: HOLDER }]);
});

it("超时以后才迟迟写进去 · 重写时撞上的正是自己那份：算写成，动作交出来一次", async () => {
  const rig = await openRig();
  const seen = rig.watch();
  rig.docs.plan({ outcome: "lands_late" });
  expect(await rig.apply(message("a", TEXT))).toEqual(applied([sendTo(HOLDER, "a")]));
  expect(seen.landed()).toBe(1);
  expect((await rig.registry()).messages).toEqual([{ id: "a", text: TEXT, sendingTo: HOLDER }]);
});

it.each(["lands_then_fails", "never_lands"] as const)("还没有登记时的第一次写 · %s：起第一个的动作交出来一次", async (outcome) => {
  const rig = await openEmptyRig();
  rig.docs.plan({ outcome });
  expect(actionTypes(await rig.actionsOf(askToStart("r0")))).toEqual(["start_candidate"]);
  expect((await rig.registry()).replacement).toMatchObject({ id: "r0", stage: "starting_next" });
});

interface Lookalike {
  readonly how: string;
  readonly theirs: StoreEvent;
  /** 两边交出来的动作合起来。 */
  readonly sent: readonly object[];
  readonly stored: readonly object[];
}
const LOOKALIKES: readonly Lookalike[] = [
  { how: "同一条消息，写出来的登记一字不差", theirs: message("a", TEXT), sent: [sendTo(HOLDER, "a")], stored: [{ id: "a", text: TEXT, sendingTo: HOLDER }] },
  { how: "同一个编号，只差一个标点", theirs: message("a", `${TEXT}。`), sent: [sendTo(HOLDER, "a", `${TEXT}。`)], stored: [{ id: "a", text: `${TEXT}。`, sendingTo: HOLDER }] },
  {
    how: "同一句话，只差编号", theirs: message("b", TEXT), sent: [sendTo(HOLDER, "b")],
    stored: [{ id: "b", text: TEXT, sendingTo: HOLDER }, { id: "a", text: TEXT, sendingTo: null }],
  },
];
it.each(LOOKALIKES)("写报错以后别人写了另一份 · $how：不认成自己的，照新读到的重算", async ({ theirs, sent, stored }) => {
  const rig = await openRig();
  const there = rig.open();
  const issued: ReplacementAction[] = [];
  rig.docs.plan({ outcome: "never_lands", meanwhile: async () => { issued.push(...await rig.actionsOf(theirs, there)); } });
  issued.push(...await rig.actionsOf(message("a", TEXT)));
  expect(issued).toEqual(sent);
  expect((await rig.registry()).messages).toEqual(stored);
});

it("写报错以后读回来是读不懂的 · 照实说，不当成没有对接，也不覆盖它", async () => {
  const rig = await openRig();
  const newer = { format: 7, coordinators: [] };
  rig.docs.plan({ outcome: "never_lands", meanwhile: () => { rig.docs.plant(rig.docName(), newer); return nextTurn(); } });
  expect(await rig.apply(message("a", TEXT))).toEqual({ outcome: "too_new" });
  expect(rig.docs.stored(rig.docName()).value).toEqual(newer);
});

/** 让读一直失败，推着时钟走，核对这期间什么都没发生；最后恢复读。 */
async function expectNothingWhileUnreadable(rig: Rig, isDone: () => boolean): Promise<void> {
  const seen = rig.watch();
  for (let round = 0; round < 40; round += 1) {
    const readsBefore = rig.docs.reads.length;
    await nextTurn();
    // 两次读之间要等一会儿，等的时候不读。
    expect(rig.docs.reads.length - readsBefore).toBeLessThanOrEqual(1);
    expect(rig.clock.wakeNext()).toBe(true);
  }
  expect(isDone()).toBe(false);
  expect([seen.attempts(), seen.untouched()]).toEqual([0, true]);
  expect(await rig.actionsOf(message("z", TEXT), rig.store, OTHER_PROJECT)).toEqual([sendTo(HOLDER, "z")]);
  rig.docs.failingReads.clear();
}
/** 写报错，接着读不到：`outcome` 是那次写到底落没落。后面再排一条消息。 */
async function loseTouch(rig: Rig, event: StoreEvent, outcome: "lands_then_fails" | "never_lands"): Promise<readonly (readonly ReplacementAction[])[]> {
  rig.docs.plan({ outcome, meanwhile: () => { rig.docs.failingReads.set(rig.docName(), Infinity); return nextTurn(); } });
  let done = false;
  const all = Promise.all([event, message("later", TEXT)].map(async (each) => {
    const result = await rig.store.apply(PROJECT, each);
    done = true;
    if (result.outcome !== "applied") throw new Error(`came to ${result.outcome}`);
    return result.actions;
  }));
  while (rig.docs.failingReads.size === 0) await nextTurn();
  await nextTurn();
  await expectNothingWhileUnreadable(rig, () => done);
  return rig.settle(all);
}

it.each(["lands_then_fails", "never_lands"] as const)("写报错又读不到 · %s：一直读，这期间没有动作、没有写入、后面的排着；恢复以后接得上", async (outcome) => {
  const rig = await openRig();
  const seen = rig.watch();
  expect(await loseTouch(rig, message("a", TEXT), outcome)).toEqual([[sendTo(HOLDER, "a")], []]);
  expect(seen.landed()).toBe(2);
  expect((await rig.registry()).messages.map(({ id }) => id)).toEqual(["a", "later"]);
});

interface Promotion {
  readonly kind: string;
  /** 转正前的登记已经存好，返回会转正的那个事件。 */
  readonly open: () => Promise<{ readonly rig: Rig; readonly promoting: StoreEvent }>;
  readonly before: { readonly terminalId: string; readonly term: number } | null;
  readonly after: object;
  readonly stage: string;
  /** 旧登记里记着的新终端。起第一个时它跟转正在同一次写里，没写成就没有，靠换新编号去找。 */
  readonly known: string | null;
  /** 转正以后要收尾的。 */
  readonly swapWork: readonly string[];
}
async function openBeforePromotion(rig: Rig, request: StoreEvent): Promise<{ readonly rig: Rig; readonly promoting: StoreEvent }> {
  const reading = await rig.store.read(PROJECT);
  const steps = await recordSteps(reading.state === "found" ? reading.registry : emptyRegistry(), (world) => {
    world.feed(request);
    world.reach("swapping");
  });
  await rig.replay(steps.slice(0, -1));
  const last = steps.at(-1);
  if (last === undefined) throw new Error("nothing was recorded");
  rig.clock.now = last.now;
  return { rig, promoting: last.event };
}
const PROMOTIONS: readonly Promotion[] = [
  {
    kind: "换新", open: async () => openBeforePromotion(await openRig(), askToReplace("r1")), stage: "verifying_takeover", known: NEXT,
    before: { terminalId: HOLDER, term: 1 }, after: { terminalId: NEXT, term: 2 }, swapWork: ["revoke_credential", "disconnect_wait", "switch_labels"],
  },
  {
    kind: "起第一个", open: async () => openBeforePromotion(await openEmptyRig(), askToStart("r1")), stage: "starting_next", known: null,
    before: null, after: { terminalId: NEXT, term: 1 }, swapWork: ["switch_labels"],
  },
];
const PROMOTION_WORK = ["revoke_credential", "disconnect_wait", "switch_labels", "close_previous", "close_candidate", "push", "reread_registry"];

/** 交出来的动作里跟转正、退回有关的，和存下来的登记。 */
async function outcomeOf(rig: Rig, actions: readonly ReplacementAction[] = []): Promise<object> {
  const { current, lastFailure, pendingClose, replacement } = await rig.registry();
  return {
    work: actionTypes(actions).filter((type) => PROMOTION_WORK.includes(type)),
    closes: actions.flatMap((action) => (action.type === "close_candidate" ? [action.terminalId] : [])),
    current: current === null ? null : { terminalId: current.terminalId, term: current.term },
    stage: replacement?.stage, failure: lastFailure === null ? null : { stage: lastFailure.stage, code: lastFailure.code },
    toClose: pendingClose.map(({ terminalId }) => terminalId),
  };
}
const forward = ({ after, before, swapWork }: Promotion): object =>
  ({ work: swapWork, closes: [], current: after, stage: "swapping", failure: null, toClose: before === null ? [] : [before.terminalId] });
const rolledBack = ({ before, known, stage }: Promotion): object => ({
  work: ["close_candidate", "push"], closes: [known], current: before, stage: "rolling_back", failure: { stage, code: "promotion_not_written" }, toClose: [],
});

it.each(PROMOTIONS)("转正那次写报错 · $kind · 读回来是新的：往前走", async (promotion) => {
  const { rig, promoting } = await promotion.open();
  rig.docs.plan({ outcome: "lands_then_fails" });
  expect(await outcomeOf(rig, await rig.actionsOf(promoting))).toEqual(forward(promotion));
});

it.each(PROMOTIONS)("转正那次写报错 · $kind · 读回来是旧的：退回，不再转一次；叫调用的人扔掉以前没做的动作", async (promotion) => {
  const { rig, promoting } = await promotion.open();
  rig.docs.plan({ outcome: "never_lands" });
  const result = await rig.apply(promoting);
  expect(result).toMatchObject({ outcome: "applied", dropEarlierActions: true });
  expect(await outcomeOf(rig, "actions" in result ? result.actions : [])).toEqual(rolledBack(promotion));
});

it.each(PROMOTIONS)("转正那次写报错 · $kind · 退回那次写也超时、其实写成了：退一次，动作交出来一次", async (promotion) => {
  const { rig, promoting } = await promotion.open();
  const seen = rig.watch();
  rig.docs.plan({ outcome: "never_lands" }, { outcome: "lands_then_fails" });
  expect(await outcomeOf(rig, await rig.actionsOf(promoting))).toEqual(rolledBack(promotion));
  expect([seen.attempts(), seen.landed()]).toEqual([2, 1]);
});

it.each(PROMOTIONS)("转正那次写报错 · $kind · 正要写退回，转正那份才迟迟落地：往前走，不收新的", async (promotion) => {
  const { rig, promoting } = await promotion.open();
  rig.docs.plan({ outcome: "lands_late" });
  expect(await outcomeOf(rig, await rig.actionsOf(promoting))).toEqual(forward(promotion));
});

it.each([
  { when: "转正那次写还没回话时", before: [], outcome: "never_lands" },
  { when: "正要写退回时", before: [{ outcome: "never_lands" }], outcome: "answers" },
] as const)("转正那次写报错 · $when，别处存进来一条消息：退回，消息还在，归旧的", async ({ before, outcome }) => {
  const [promotion] = PROMOTIONS;
  if (promotion === undefined) throw new Error("no promotion to try");
  const { rig, promoting } = await promotion.open();
  const there = rig.open();
  rig.docs.plan(...before, { outcome, meanwhile: () => rig.actionsOf(message("a", TEXT), there) });
  expect(await outcomeOf(rig, await rig.actionsOf(promoting))).toEqual(rolledBack(promotion));
  expect((await rig.registry()).messages).toMatchObject([{ id: "a", text: TEXT }]);
});

it.each(PROMOTIONS)("转正那次写报错 · $kind · 读不到就一直读，恢复以后是新的：往前走", async (promotion) => {
  const { rig, promoting } = await promotion.open();
  // 起第一个的那种，别的项目要先有对接，才看得出它不受影响。
  await giveOtherProjectACoordinator(rig);
  const [actions] = await loseTouch(rig, promoting, "lands_then_fails");
  expect(await outcomeOf(rig, actions)).toEqual(forward(promotion));
});

it.each(PROMOTIONS)("转正那次写报错 · $kind · 读不到就一直读，恢复以后是旧的：退回", async (promotion) => {
  const { rig, promoting } = await promotion.open();
  await giveOtherProjectACoordinator(rig);
  const [actions] = await loseTouch(rig, promoting, "never_lands");
  expect(await outcomeOf(rig, actions)).toEqual(rolledBack(promotion));
});

async function giveOtherProjectACoordinator(rig: Rig): Promise<void> {
  const ready = await openRig();
  rig.docs.plant(rig.docName(OTHER_PROJECT), ready.docs.stored(ready.docName(OTHER_PROJECT)).value);
}
