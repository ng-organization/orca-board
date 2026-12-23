// 等的时候改了设置再点一次、换成后不留旧对接的数、start 时才发现现任死了、现任必须是最近一任。
import { expect, it } from "vitest";
import {
  candidateOf, createWorld, FIRST, LAUNCH, LIMITS, loadCoordinatorModules, probeCodeOf, registryWithCurrent, startRequest, worldAt, worldWaitingAgain,
  type CoordinatorWorld, type ReplacementEvent,
} from "./replacement-machine-test-fixture.ts";

const NEXT = candidateOf("r1");
const NEW_LAUNCH = { ...LAUNCH, model: "claude-sonnet-5-6" };
const NO_COORDINATOR = { type: "push", code: "no_coordinator" };

function changedRequest(launch: typeof LAUNCH, onFacts = false): ReplacementEvent {
  return {
    type: "replace_requested", replacementId: "r2", reason: "settings_changed", onFacts, probeCode: probeCodeOf("r2"), launch,
    limits: { ...LIMITS, idleWaitMs: LIMITS.idleWaitMs * 2 },
  };
}

it("新的还没起，改了设置再点：起出来的是新设置，编号、上限、原因都不动，走到换成", async () => {
  for (const changed of [{ model: "claude-sonnet-5-6" }, { effort: null }, { accountId: "account-z" }]) {
    const launch = { ...LAUNCH, ...changed };
    const world = await worldAt("waiting_idle");
    const waiting = world.registry.replacement;
    world.tick("answering", 60_000);
    expect(world.feed(changedRequest(launch))).toMatchObject({ refused: null, actions: [] });
    expect(world.registry.replacement).toEqual({ ...waiting, launch });
    expect(world.tick("idle").actions).toEqual([{ type: "start_candidate", replacementId: "r1", launch }]);
    world.settle();
    expect(world.registry).toMatchObject({ replacement: null, current: { terminalId: NEXT, accountId: launch.accountId, term: 2 } });
  }
});

it("新的还没起，改了设置又选按事实换：当场按新设置起", async () => {
  const world = await worldAt("waiting_idle");
  const joined = world.feed(changedRequest(NEW_LAUNCH, true));
  expect(joined).toMatchObject({ refused: null, actions: [{ type: "start_candidate", replacementId: "r1", launch: NEW_LAUNCH }] });
  expect(world.registry.replacement).toMatchObject({ id: "r1", reason: "manual", onFacts: true });
});

it("新的已经起好，设置不一样的回「正在换」，登记不变，选了按事实换也一样；设置一样的照旧算同一次", async () => {
  for (const changed of [{ model: "claude-sonnet-5-6" }, { effort: null }, { accountId: "account-z" }]) {
    for (const onFacts of [false, true]) {
      const world = await worldWaitingAgain();
      const before = world.registry;
      expect(world.feed(changedRequest({ ...LAUNCH, ...changed }, onFacts))).toMatchObject({ refused: "in_progress", actions: [] });
      expect(world.registry).toEqual(before);
    }
  }
  const same = await worldWaitingAgain();
  const waiting = same.registry.replacement;
  expect(same.feed(changedRequest({ ...LAUNCH }))).toMatchObject({ refused: null, actions: [] });
  expect(same.registry.replacement).toEqual(waiting);
  expect(same.feed(changedRequest({ ...LAUNCH }, true)).actions).toEqual([{ type: "assemble_facts", replacementId: "r1" }]);
});

function withOldNumbers(world: CoordinatorWorld): void {
  world.registry = { ...world.registry, usage: { tokens: 310_000, at: world.now }, lastDeferral: { current: "answering", at: world.now } };
}

it("转正那一次写就清掉旧对接的用量和「上次没等到」，换新和 start 都一样", async () => {
  const replaced = await worldAt("verifying_takeover");
  withOldNumbers(replaced);
  replaced.reach("swapping");
  expect(replaced.registry).toMatchObject({ current: { terminalId: NEXT }, usage: null, lastDeferral: null });

  const started = await createWorld();
  started.die(FIRST);
  withOldNumbers(started);
  started.feed(startRequest("s1"));
  started.reach("swapping");
  expect(started.registry).toMatchObject({ current: { terminalId: candidateOf("s1") }, usage: null, lastDeferral: null });
});

it("没换成：旧对接的用量留着", async () => {
  const world = await worldAt("verifying_takeover");
  withOldNumbers(world);
  const { usage } = world.registry;
  world.restart();
  world.settle();
  expect(world.registry).toMatchObject({ current: { terminalId: FIRST, term: 1 }, usage });
});

it("点 start 才发现现任死了：当场推一次「没有对接」，后面失败、退回、重启、迟到的死讯都不重复推", async () => {
  const world = await createWorld();
  world.alive.delete(FIRST);
  const events: readonly ReplacementEvent[] = [
    startRequest("s1"),
    { type: "terminal_gone", terminalId: FIRST },
    { type: "candidate_start_failed", replacementId: "s1" },
    { type: "backend_restarted" },
    { type: "candidate_closed", replacementId: "s1" },
    { type: "tick", current: "unreadable" },
    startRequest("s2"),
    { type: "backend_restarted" },
    { type: "candidate_closed", replacementId: "s2" },
    { type: "terminal_gone", terminalId: FIRST },
  ];
  // 直接数每一步发出的动作：重启会丢掉还没做的，从做完的里面数会漏。
  const told = events.map((event) => world.feed(event).actions.filter((action) => JSON.stringify(action) === JSON.stringify(NO_COORDINATOR)).length);
  expect(told).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect(world.registry).toMatchObject({ replacement: null, current: { terminalId: FIRST, gone: true } });
});

it("登记的格式：现任不是最近一任的，读不进来", async () => {
  const { CoordinatorRegistrySchema } = await loadCoordinatorModules();
  const registry = registryWithCurrent();
  for (const recentTerminalIds of [[], ["m1:stranger"], [FIRST, "m1:stranger"]]) {
    expect(() => CoordinatorRegistrySchema.parse({ ...registry, recentTerminalIds })).toThrow();
  }
  expect(CoordinatorRegistrySchema.parse({ ...registry, recentTerminalIds: ["m1:stranger", FIRST] }).current?.terminalId).toBe(FIRST);
});
