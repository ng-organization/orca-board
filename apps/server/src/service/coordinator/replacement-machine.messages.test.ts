// 存着的消息，和后台给对接的交代。
import { expect, it } from "vitest";
import {
  candidateOf, createWorld, FIRST, replaceRequest, worldAt, type CoordinatorWorld,
} from "./replacement-machine-test-fixture.ts";

const NEXT = candidateOf("r1");
const STOP = "先别合 #1190，等我看完**样子图**再说。\n——晚上回你";
const QUOTA = "额度只剩 12% 了？那 `wg-1160` 先停，别的照跑。";
const NAME = "「换新对接」这个按钮，改叫“换一个对接”会不会更清楚？";
const LATE = "刚才那三条看到了吗？没看到就回我一声。";

/** 交单时到了期限，退回。 */
function failByDeadline(world: CoordinatorWorld): void {
  world.pending = [];
  world.tickAtDeadline("answering");
}

it("请旧的写单以前照常给旧的；从请它写单起先存着，换成以后按先后全给新的", async () => {
  const world = await worldAt("starting_next");
  world.receive(STOP);
  world.runPending();
  expect(world.received(FIRST)).toEqual([STOP]);
  expect(world.stage).toBe("verifying_takeover");
  world.receive(QUOTA, NAME);
  world.tick("answering");
  world.runPending();
  expect(world.received(FIRST)).toEqual([STOP]);
  world.settle();
  expect(world.received(FIRST)).toEqual([STOP]);
  expect(world.received(NEXT)).toEqual(["you_are_coordinator", QUOTA, NAME]);
  expect(world.registry.messages).toEqual([]);
  expect(world.violations).toEqual([]);
});

it("要接手单、核对时来的消息，退回以后按先后全给旧的", async () => {
  const world = await worldAt("requesting_handoff");
  world.receive(STOP, QUOTA);
  failByDeadline(world);
  world.receive(NAME);
  world.settle();
  expect(world.received(FIRST)).toEqual(["not_replaced", STOP, QUOTA, NAME]);
  expect(world.received(NEXT)).toEqual([]);
});

it("同一个编号来两次只存一次；送到以后再来，也不再送", async () => {
  const world = await worldAt("requesting_handoff");
  world.receive(STOP, STOP);
  expect(world.registry.messages).toHaveLength(1);
  world.settle();
  world.receive(STOP);
  world.settle();
  expect(world.received(NEXT)).toEqual(["you_are_coordinator", STOP]);
});

it("存着三条，发完一条时重启：剩两条接着发，中间新来的排在后面", async () => {
  const world = await worldAt("verifying_takeover");
  world.receive(STOP, QUOTA, NAME);
  while (!world.received(NEXT).includes(STOP)) {
    if (world.pending.length > 0) world.runNext();
    else world.tick();
  }
  expect(world.received(NEXT)).toEqual(["you_are_coordinator", STOP]);
  world.restart();
  world.receive(LATE);
  world.settle();
  expect(world.received(NEXT)).toEqual(["you_are_coordinator", STOP, QUOTA, NAME, LATE]);
});

it("送到了、还没来得及记下就重启：查过再说，不重发", async () => {
  const world = await createWorld();
  world.receive(STOP, QUOTA);
  expect(world.perform()).toMatchObject({ type: "delivery_confirmed" });
  expect(world.restart().actions.map((action) => action.type)).toEqual(["check_delivery"]);
  world.settle();
  expect(world.received(FIRST)).toEqual([STOP, QUOTA]);
});

it("新的停在框上，一条都发不进去：转正照样结束，马上能再换；没发完的按先后全归下一任", async () => {
  const world = await worldAt("verifying_takeover");
  world.receive(STOP, QUOTA);
  world.blocked.add(NEXT);
  world.settle();
  expect(world.stage).toBeNull();
  expect(world.registry.current).toMatchObject({ terminalId: NEXT, term: 2 });
  expect(world.received(NEXT)).toEqual([]);
  world.receive(NAME);
  expect(world.feed(replaceRequest("r2", true)).refused).toBeNull();
  world.settle();
  expect(world.registry.current).toMatchObject({ terminalId: candidateOf("r2"), term: 3 });
  expect(world.received(candidateOf("r2"))).toEqual(["you_are_coordinator", STOP, QUOTA, NAME]);
  expect(world.received(NEXT)).toEqual([]);
});

it("旧的停在框上，一条都发不进去：退回照样结束，马上能再换；没发完的按先后全归新的", async () => {
  const world = await worldAt("requesting_handoff");
  world.blocked.add(FIRST);
  world.receive(STOP, QUOTA);
  failByDeadline(world);
  world.settle();
  expect(world.stage).toBeNull();
  expect(world.registry.messages.map((message) => message.text)).toEqual([STOP, QUOTA]);
  world.receive(NAME);
  expect(world.feed(replaceRequest("r2", true)).refused).toBeNull();
  world.settle();
  expect(world.received(candidateOf("r2"))).toEqual(["you_are_coordinator", STOP, QUOTA, NAME]);
});

it("转正写成以后马上重启：新的仍然收到「你现在是对接」，只收一次", async () => {
  const world = await worldAt("swapping");
  world.restart();
  world.settle();
  expect(world.received(NEXT)).toEqual(["you_are_coordinator"]);
});

it("请旧的写过单再退回：队最前面是「这次没换成，你照常当对接」；没请过就没有", async () => {
  const asked = await worldAt("requesting_handoff");
  asked.receive(STOP);
  failByDeadline(asked);
  asked.settle();
  expect(asked.received(FIRST)).toEqual(["not_replaced", STOP]);

  const beforeAsking = await worldAt("starting_next");
  beforeAsking.receive(STOP);
  failByDeadline(beforeAsking);
  beforeAsking.receive(QUOTA);
  beforeAsking.restart();
  beforeAsking.settle();
  expect(beforeAsking.received(FIRST)).toEqual([STOP, QUOTA]);

  const onFacts = await createWorld();
  onFacts.feed(replaceRequest("r1", true));
  onFacts.reach("requesting_handoff");
  onFacts.restart();
  onFacts.settle();
  expect(onFacts.registry).toMatchObject({ replacement: null, current: { terminalId: FIRST } });
  expect(onFacts.received(FIRST)).toEqual([]);
});

it("「这次没换成」还没发出去，下一次又换成了：新的收不到它", async () => {
  const world = await worldAt("requesting_handoff");
  world.blocked.add(FIRST);
  failByDeadline(world);
  world.settle();
  expect(world.registry.instructions).toMatchObject([{ code: "not_replaced", term: 1 }]);
  world.feed(replaceRequest("r2", true));
  world.settle();
  expect(world.registry.instructions).toEqual([]);
  expect(world.received(candidateOf("r2"))).toEqual(["you_are_coordinator"]);
  expect(world.received(FIRST)).toEqual([]);
});

it("没处理完的后台消息、处理过的编号，换成和退回都原样留着", async () => {
  for (const succeeds of [true, false]) {
    const world = await worldAt("waiting_idle");
    const notices = [{ id: "report:wg-1160:7", body: { summary: "#1160 交差了，**等你看**" }, batchId: "batch-1" }];
    const processedIds = { reports: ["report:wg-1160:6"], others: ["main-ahead:3c76ab00"] };
    world.registry = { ...world.registry, notices, processedIds };
    world.reach("requesting_handoff");
    if (!succeeds) failByDeadline(world);
    world.settle();
    expect(world.registry.current?.term).toBe(succeeds ? 2 : 1);
    expect(world.registry).toMatchObject({ replacement: null, notices, processedIds });
  }
});
