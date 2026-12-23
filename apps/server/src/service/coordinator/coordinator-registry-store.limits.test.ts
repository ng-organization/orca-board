// #1427 登记的大小：快满时拒收新消息、满着也换得了；处理过的编号留最近 1000 个。约定见 coordinator-registry-store-test-fixture.ts 开头。
import { expect, it } from "vitest";
import {
  candidateOf, type CoordinatorRegistry, type CoordinatorWorld,
} from "./replacement-machine-test-fixture.ts";
import {
  askToReplace, HOLDER, largeBody, message, MIB, openEmptyRig, openRig, recordSteps, type Rig, type Step, type StoreEvent,
} from "./coordinator-registry-store-test-fixture.ts";

const NEXT = candidateOf("r1");
/** 一句三十多个字，带引号和换行：存进去以后，字节数比字数多得多。 */
const SENTENCE = "换新的时候别把我刚说的话弄丢了，\"收到\"要等真的存好再说。\n";
const idsIn = ({ messages }: CoordinatorRegistry): readonly string[] => messages.map(({ id }) => id);

interface FullRig {
  readonly rig: Rig;
  readonly accepted: readonly string[];
}
/** 从大到小往里塞，每一种都塞到拒收为止，最后连一个字都收不进。第一条发不出去，所以一条都不会送走。 */
async function fillUp(): Promise<FullRig> {
  const rig = await openRig();
  const accepted: string[] = [];
  for (const text of [SENTENCE.repeat(2_000), SENTENCE.repeat(200), SENTENCE.repeat(12), "好"]) {
    for (let index = 0; ; index += 1) {
      const id = `${String(text.length)}-${String(index)}`;
      const seen = rig.watch();
      const result = await rig.apply(message(id, text));
      if (result.outcome === "full") {
        expect([seen.attempts(), seen.untouched()]).toEqual([0, true]);
        break;
      }
      expect(result.outcome).toBe("applied");
      accepted.push(id);
      if (accepted.length > 500) throw new Error("it never fills up");
    }
  }
  return { rig, accepted };
}

it("快满了 · 真的塞到拒收：返回「满了」，登记不变，存着的一条不少，没有一次写入超过 1 MiB", async () => {
  const { rig, accepted } = await fillUp();
  expect(accepted.length).toBeGreaterThan(3);
  expect(idsIn(await rig.registry())).toEqual(accepted);
  expect(Math.max(...rig.docs.writeBytes)).toBeLessThanOrEqual(MIB);
  // 已经存着的那条再来一次，不是新消息。
  expect(await rig.apply(message(accepted[0] ?? "", "好"))).toMatchObject({ outcome: "applied", actions: [] });
});

/** 接手单和逐项确认换成最大的那种。 */
function withLargeBodies({ event, ...step }: Step): Step {
  const isLarge = event.type === "handoff_submitted" || event.type === "facts_assembled" || event.type === "takeover_confirmed";
  const large: StoreEvent = isLarge ? { ...event, body: largeBody(event.type) } : event;
  return { ...step, event: large };
}
/** 两个对接都停在框上，什么都发不进去：从头到尾都是满的。 */
const alwaysFull = (play: (world: CoordinatorWorld) => void) => (world: CoordinatorWorld): void => {
  world.blocked.add(HOLDER).add(NEXT);
  world.restart();
  world.settle();
  world.feed(askToReplace("r1"));
  world.reach("verifying_takeover");
  play(world);
};

it.each([
  {
    way: "走到换成", play: (world: CoordinatorWorld): void => { world.settle(); },
    end: { replacement: null, pendingClose: [], current: { terminalId: NEXT, term: 2 }, lastHandoff: { body: largeBody("handoff_submitted") } },
  },
  {
    way: "走到退回", play: (world: CoordinatorWorld): void => {
      world.runPending();
      world.tickAtDeadline("answering");
      world.settle();
    },
    end: { replacement: null, pendingClose: [], current: { terminalId: HOLDER, term: 1 }, lastFailure: { stage: "verifying_takeover", code: "timed_out" } },
  },
])("快满了 · 满着换一次，$way：每一步都写得进去，存着的一条不少", async ({ play, end }) => {
  const { rig, accepted } = await fillUp();
  const steps = await recordSteps(await rig.registry(), alwaysFull(play));
  const issued = await rig.replay(steps.map(withLargeBodies));
  expect(issued).toEqual(steps.map(({ result }) => result.actions));
  const registry = await rig.registry();
  expect(registry).toMatchObject(end);
  expect(idsIn(registry)).toEqual(accepted);
  expect(Math.max(...rig.docs.writeBytes)).toBeLessThanOrEqual(MIB);
});

const numbered = (label: string, count: number): readonly string[] => Array.from(Array.from({ length: count }).keys(), (index) => `${label}-${String(index)}`);
/** 收进来再送到，编号就进了「处理过」。 */
async function deliver(rig: Rig, id: string): Promise<void> {
  expect(await rig.actionsOf(message(id))).toMatchObject([{ type: "send_message", to: HOLDER, id }]);
  await rig.actionsOf({ type: "delivery_confirmed", id });
}

it("处理过的编号 · 超过 1000 个：最近的 1000 个还在，还挡得住重复的；上报的一个不裁", async () => {
  const rig = await openRig();
  const [old, reports] = [numbered("old", 999), numbered("report", 1_500)];
  rig.editStored((registry) => ({ ...registry, processedIds: { reports, others: old } }));
  const fresh = numbered("new", 4);
  for (const id of fresh) await deliver(rig, id);
  const { processedIds } = await rig.registry();
  expect(processedIds.others).toEqual([...old.slice(3), ...fresh]);
  expect(processedIds.reports).toEqual(reports);
  const seen = rig.watch();
  for (const id of ["old-3", "old-998", "new-0", "new-3", "report-0"]) expect(await rig.actionsOf(message(id))).toEqual([]);
  expect(seen.attempts()).toBe(0);
});

it("处理过的编号 · 正好 1000 个：一个不裁", async () => {
  const rig = await openEmptyRig();
  const ready = await openRig();
  rig.docs.plant(rig.docName(), ready.storedObject());
  rig.editStored((registry) => ({ ...registry, processedIds: { reports: [], others: numbered("old", 999) } }));
  await deliver(rig, "new-0");
  expect((await rig.registry()).processedIds.others).toEqual([...numbered("old", 999), "new-0"]);
});
