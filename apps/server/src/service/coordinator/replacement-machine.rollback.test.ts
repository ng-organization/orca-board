// 转正那次写、退回、转正以后新的死了、关旧的、失败推送。
import { expect, it } from "vitest";
import {
  candidateOf, createWorld, FIRST, LAUNCH, probeCodeOf, replaceRequest, startRequest, worldAt,
  type AdvanceResult, type FailureCode, type CoordinatorWorld, type Stage,
} from "./replacement-machine-test-fixture.ts";

const NEXT = candidateOf("r1");
const NO_COORDINATOR = { type: "push", code: "no_coordinator" };
const failurePush = (stage: Stage, reason: FailureCode): object => ({ type: "push", code: "replacement_failed", stage, reason });
const typesOf = (result: AdvanceResult): readonly string[] => result.actions.map((action) => action.type);

/** 转正那次写已经发出去、结果还不知道：world 里还是旧的登记，promoted 是要写进去的那份。 */
async function promotionInFlight(): Promise<{ world: CoordinatorWorld; promoted: AdvanceResult }> {
  const world = await worldAt("verifying_takeover");
  world.runPending();
  const promoted = world.preview({ type: "tick", current: "idle" });
  expect(promoted.registry.replacement?.stage).toBe("swapping");
  return { world, promoted };
}
function expectOldStillInCharge(world: CoordinatorWorld): void {
  expect(world.registry).toMatchObject({ current: { terminalId: FIRST, term: 1, gone: false }, pendingClose: [], replacement: null });
  expect([...world.alive]).toEqual([FIRST]);
  expect(world.trace.filter((line) => line.endsWith(FIRST))).toEqual([]);
}

it("转正是一次写：换现任、任期加一、旧的进待关清单、「你现在是对接」全在同一份登记里", async () => {
  const { world, promoted } = await promotionInFlight();
  expect(world.registry).toMatchObject({ current: { terminalId: FIRST, term: 1 }, pendingClose: [], instructions: [] });
  expect(promoted.registry).toMatchObject({
    current: { terminalId: NEXT, accountId: LAUNCH.accountId, term: 2, gone: false },
    pendingClose: [{ terminalId: FIRST, accountId: "account-a", term: 1, credentialRevoked: false }],
    instructions: [{ code: "you_are_coordinator", term: 2 }],
  });
});

it("转正那次写报错、重读到是新的：往前走到换成，旧的才关", async () => {
  const { world, promoted } = await promotionInFlight();
  const result = world.feed({ type: "promotion_unsettled", reread: promoted.registry });
  expect(world.stage).toBe("swapping");
  expect(typesOf(result)).not.toContain("close_candidate");
  world.settle();
  expect(world.registry).toMatchObject({ current: { terminalId: NEXT, term: 2 }, replacement: null, pendingClose: [] });
  expect(world.trace).toEqual([`revoke ${FIRST}`, `close ${FIRST}`]);
  expect(world.received(NEXT)).toEqual(["you_are_coordinator"]);
});

it("转正那次写报错、重读到是旧的：退回，候选收掉，旧的照常", async () => {
  const { world } = await promotionInFlight();
  world.feed({ type: "promotion_unsettled", reread: world.registry });
  expect(world.stage).toBe("rolling_back");
  expect(world.registry.lastFailure).toMatchObject({ stage: "verifying_takeover", code: "promotion_not_written" });
  world.settle();
  expectOldStillInCharge(world);
});

it("转正那次写报错、读不到：两边都不收，登记不动，接着读；读到以后再定", async () => {
  const { world, promoted } = await promotionInFlight();
  const before = world.registry;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    expect(world.feed({ type: "promotion_unsettled", reread: null }).actions).toEqual([{ type: "reread_registry" }]);
    expect(world.registry).toEqual(before);
  }
  expect([...world.alive].sort()).toEqual([FIRST, NEXT].sort());
  world.feed({ type: "promotion_unsettled", reread: promoted.registry });
  world.settle();
  expect(world.registry.current).toMatchObject({ terminalId: NEXT, term: 2 });
});

it("先写「正在退回」：登记真的变了，迟到的确认、试探、说完都不能再转正", async () => {
  const world = await worldAt("verifying_takeover");
  world.pending = [];
  const before = world.registry;
  world.tickAtDeadline("idle");
  expect(world.registry).not.toEqual(before);
  expect(world.stage).toBe("rolling_back");
  world.feed({ type: "takeover_confirmed", replacementId: "r1", body: "late", passed: true });
  world.feed({ type: "probe_answered", replacementId: "r1", code: probeCodeOf("r1") });
  world.tick("idle");
  expect(world.registry).toMatchObject({ current: { terminalId: FIRST, term: 1 }, replacement: { stage: "rolling_back" } });
});

it("退回做到一半时重启：接着退完，不接着换", async () => {
  const world = await worldAt("verifying_takeover");
  world.muted.add("close_candidate");
  world.tickAtDeadline("answering");
  world.runPending();
  expect(world.alive.has(NEXT)).toBe(true);
  world.restart();
  expect(world.stage).toBe("rolling_back");
  world.muted.clear();
  world.settle();
  expectOldStillInCharge(world);
});

it("起新的起到一半重启：按编号收掉候选，不管起没起来", async () => {
  const world = await worldAt("starting_next");
  expect(world.perform()).toMatchObject({ type: "candidate_started", terminalId: NEXT });
  expect(world.restart().actions).toContainEqual({ type: "close_candidate", replacementId: "r1", terminalId: null });
  world.settle();
  expectOldStillInCharge(world);
});

it("起出来的模型、思考强度或账号不对：退回", async () => {
  for (const wrong of [{ model: "claude-sonnet-5-6" }, { effort: null }, { accountId: "account-z" }]) {
    const world = await worldAt("starting_next");
    world.perform();
    world.feed({ type: "candidate_started", replacementId: "r1", terminalId: NEXT, actual: { ...LAUNCH, ...wrong }, current: "idle" });
    expect(world.registry.lastFailure).toMatchObject({ stage: "starting_next", code: "candidate_mismatch" });
    world.settle();
    expectOldStillInCharge(world);
  }
});

it("两个都死：不管谁先死，候选收掉，只报一次「没有对接」，位子空出来", async () => {
  for (const order of [[FIRST, NEXT], [NEXT, FIRST]]) {
    const world = await worldAt("verifying_takeover");
    for (const terminalId of order) world.die(terminalId);
    world.settle();
    expect(world.registry).toMatchObject({ replacement: null, current: { terminalId: FIRST, term: 1, gone: true } });
    expect(world.pushes.filter((push) => JSON.stringify(push) === JSON.stringify(NO_COORDINATOR))).toHaveLength(1);
    expect(world.feed(startRequest("s1")).refused).toBeNull();
  }
});

it("重启时旧的也死了：等旧的那步往下走；中间三步退回，报「没有对接」，候选不留", async () => {
  const waiting = await worldAt("waiting_idle");
  waiting.restart();
  waiting.die(FIRST);
  expect(waiting.stage).toBe("starting_next");
  for (const stage of ["starting_next", "requesting_handoff", "verifying_takeover"] as const) {
    const world = await worldAt(stage);
    world.perform();
    world.restart();
    world.die(FIRST);
    world.settle();
    expect(world.registry).toMatchObject({ replacement: null, current: { terminalId: FIRST, gone: true } });
    expect(world.pushes).toContainEqual(NO_COORDINATOR);
    expect([...world.alive]).toEqual([]);
  }
});

it("转正后新的死了：当场结束，start 能进；旧的先吊销再关，中间重启次序也不颠倒", async () => {
  for (const restarts of [0, 1]) {
    const world = await worldAt("swapping");
    world.muted.add("revoke_credential");
    world.runPending();
    expect(world.die(NEXT).actions).toContainEqual(NO_COORDINATOR);
    expect(world.registry).toMatchObject({ replacement: null, current: { terminalId: NEXT, term: 2, gone: true }, pendingClose: [{ terminalId: FIRST }] });
    for (let count = 0; count < restarts; count += 1) world.restart();
    world.settle();
    expect(world.trace).toEqual([]);
    expect(world.feed(startRequest("s1")).refused).toBeNull();
    world.muted.clear();
    world.settle();
    expect(world.trace.filter((line) => line.endsWith(FIRST))).toEqual([`revoke ${FIRST}`, `close ${FIRST}`]);
    expect(world.registry).toMatchObject({ replacement: null, pendingClose: [], current: { terminalId: candidateOf("s1"), term: 3 } });
    expect(world.violations).toEqual([]);
  }
});

it("关旧的不算正在换：第 1 任还没关掉，第 2 任照样换成第 3 任，两个旧的最后都关", async () => {
  const world = await createWorld();
  world.muted.add("close_previous");
  for (const id of ["r1", "r2"]) {
    expect(world.feed(replaceRequest(id)).refused).toBeNull();
    world.settle();
    expect(world.stage).toBeNull();
  }
  expect(world.registry.current).toMatchObject({ terminalId: candidateOf("r2"), term: 3 });
  expect(world.registry.pendingClose).toMatchObject([{ terminalId: FIRST, term: 1 }, { terminalId: NEXT, term: 2 }]);
  world.muted.clear();
  world.restart();
  world.settle();
  expect(world.registry.pendingClose).toEqual([]);
  expect([...world.alive]).toEqual([candidateOf("r2")]);
  expect(world.violations).toEqual([]);
});

it("推送：同一个原因、同一步连着失败只推第一次；步骤变了再推；换成一次以后重新算", async () => {
  const world = await createWorld();
  const failAt = (id: string, stage: "starting_next" | "requesting_handoff"): void => {
    world.feed(replaceRequest(id));
    world.reach(stage);
    world.pending = [];
    world.tickAtDeadline("answering");
    world.settle();
    expect(world.stage).toBeNull();
  };
  failAt("a1", "requesting_handoff");
  world.restart();
  failAt("a2", "requesting_handoff");
  failAt("a3", "requesting_handoff");
  expect(world.pushes).toEqual([failurePush("requesting_handoff", "timed_out")]);
  failAt("b1", "starting_next");
  expect(world.pushes).toHaveLength(2);
  world.feed(replaceRequest("ok"));
  world.settle();
  expect(world.registry.current?.term).toBe(2);
  failAt("b2", "starting_next");
  expect(world.pushes.slice(1)).toEqual([failurePush("starting_next", "timed_out"), failurePush("starting_next", "timed_out")]);
});
