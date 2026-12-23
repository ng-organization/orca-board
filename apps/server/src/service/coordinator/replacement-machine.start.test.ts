// 怎么开始：等旧的答完、按事实换、`start`、位子只有一个。
import { expect, it } from "vitest";
import {
  candidateOf, createWorld, emptyRegistry, FIRST, LIMITS, replaceRequest, startRequest, worldAt, worldWaitingAgain,
  type CurrentCondition, type CoordinatorWorld,
} from "./replacement-machine-test-fixture.ts";

const NEXT = candidateOf("r1");
const STARTED = candidateOf("s1");

/** 现任死了、没在换：该用 start 的时候。 */
async function worldWithDeadCoordinator(): Promise<CoordinatorWorld> {
  const world = await createWorld();
  world.die(FIRST);
  return world;
}
function expectReplaced(world: CoordinatorWorld): void {
  expect(world.registry).toMatchObject({ replacement: null, current: { terminalId: NEXT, term: 2, gone: false }, pendingClose: [] });
  expect([...world.alive]).toEqual([NEXT]);
}

it("等旧的答完，到上限：不换，写明它当时在做什么；不算失败、不推送，过了间隔再试", async () => {
  for (const current of ["answering", "waiting_for_answer"] satisfies CurrentCondition[]) {
    const world = await worldAt("waiting_idle");
    expect(world.registry.replacement?.deadlineAt).toBe(world.now + LIMITS.idleWaitMs);
    world.tickAtDeadline(current, 1);
    expect(world.stage).toBe("waiting_idle");
    world.tickAtDeadline(current);
    expect(world.registry).toMatchObject({
      replacement: null, lastFailure: null, lastDeferral: { current, at: world.now }, retryNotBefore: world.now + LIMITS.retryAfterMs,
    });
    world.settle();
    expect(world.pushes).toEqual([]);
    expect([...world.alive]).toEqual([FIRST]);
  }
});

it("等的时候重启：接着等同一次，期限不重新算；答完照样换成", async () => {
  const world = await worldAt("waiting_idle");
  const waiting = world.registry.replacement;
  world.tick("answering", 60_000);
  world.restart();
  expect(world.registry.replacement).toEqual(waiting);
  world.settle();
  expectReplaced(world);
});

it("等的时候再点一次：算同一次，编号和期限不变；选「按事实换」当场往下走", async () => {
  const world = await worldAt("waiting_idle");
  const waiting = world.registry.replacement;
  world.tick("waiting_for_answer", 60_000);
  expect(world.feed(replaceRequest("r2"))).toMatchObject({ refused: null, actions: [] });
  expect(world.registry.replacement).toEqual(waiting);
  const onFacts = world.feed(replaceRequest("r3", true));
  expect(onFacts.refused).toBeNull();
  expect(onFacts.actions).toMatchObject([{ type: "start_candidate", replacementId: "r1" }]);
  expect(world.registry.replacement).toMatchObject({ id: "r1", stage: "starting_next", onFacts: true });
});

it("等旧的答完时额度用完、登录失效：当场按事实拼，没请它写单，走到换成", async () => {
  for (const current of ["quota_exhausted", "login_expired"] satisfies CurrentCondition[]) {
    const world = await worldAt("waiting_idle");
    world.tick("answering");
    world.muted.add("ask_handoff");
    world.tick(current);
    expect(world.registry.replacement).toMatchObject({ stage: "starting_next", onFacts: true });
    world.runPending();
    world.tick(current);
    world.runPending();
    expectReplaced(world);
    expect(world.registry.lastHandoff).toEqual({ origin: "facts", body: { by: "backend" } });
    expect(world.pushes).toEqual([]);
  }
});

it("新的起好时旧的又在答：不请它写单，消息照常给它；答完再请，期限从这时算起，走到换成", async () => {
  for (const current of ["answering", "waiting_for_answer", "unreadable"] satisfies CurrentCondition[]) {
    const world = await worldAt("starting_next");
    const asked = world.now - 1_000;
    world.tick(current);
    world.runNext();
    expect(world.registry.replacement).toMatchObject({
      id: "r1", stage: "waiting_idle", deadlineAt: asked + LIMITS.idleWaitMs, candidate: { terminalId: NEXT }, currentAsked: false,
    });
    expect(world.pending).toEqual([]);
    world.receive("还在吗？**先答我这句**");
    world.runPending();
    expect(world.received(FIRST)).toEqual(["还在吗？**先答我这句**"]);
    world.tick(current, 600_000);
    expect(world.stage).toBe("waiting_idle");
    expect(world.tick("idle").actions).toEqual([{ type: "ask_handoff", replacementId: "r1", terminalId: FIRST }]);
    expect(world.registry.replacement).toMatchObject({ stage: "requesting_handoff", deadlineAt: world.now + LIMITS.stepMs, currentAsked: true });
    world.settle();
    expectReplaced(world);
  }
});

it("新的起好后旧的一直答到上限：两段等合着算；新的收掉，现任照旧，不算失败、不推送、不跟它说「没换成」", async () => {
  const world = await worldAt("waiting_idle");
  const upperLimit = world.now + LIMITS.idleWaitMs;
  world.tick("answering", 1_200_000);
  world.tick("idle");
  world.tick("answering");
  world.runNext();
  expect(world.registry.replacement?.deadlineAt).toBe(upperLimit);
  world.tickAtDeadline("answering", 1);
  expect(world.stage).toBe("waiting_idle");
  world.tickAtDeadline("answering");
  expect(world.registry).toMatchObject({
    lastFailure: null, lastDeferral: { current: "answering", at: upperLimit }, retryNotBefore: upperLimit + LIMITS.retryAfterMs,
  });
  world.restart();
  world.settle();
  expect(world.registry).toMatchObject({ replacement: null, lastFailure: null, current: { terminalId: FIRST, term: 1, gone: false } });
  expect([...world.alive]).toEqual([FIRST]);
  expect(world.pushes).toEqual([]);
  expect(world.received(FIRST)).toEqual([]);
});

it("新的起好、等旧的答完时重启：接着等同一次，新的接着用，不起第二个", async () => {
  const world = await worldWaitingAgain();
  const waiting = world.registry.replacement;
  world.restart();
  expect(world.registry.replacement).toEqual(waiting);
  world.muted.add("start_candidate");
  world.settle();
  expectReplaced(world);
});

it("新的起好、等旧的答完时：再点一次算同一次；选「按事实换」当场按事实拼，走到换成", async () => {
  const world = await worldWaitingAgain();
  const waiting = world.registry.replacement;
  expect(world.feed(replaceRequest("r2"))).toMatchObject({ refused: null, actions: [] });
  expect(world.registry.replacement).toEqual(waiting);
  expect(world.feed(startRequest("s1"))).toMatchObject({ refused: "in_progress", actions: [] });
  const onFacts = world.feed(replaceRequest("r3", true));
  expect(onFacts).toMatchObject({ refused: null, actions: [{ type: "assemble_facts", replacementId: "r1" }] });
  world.tick("answering");
  world.runPending();
  expectReplaced(world);
});

it("起新的期间旧的额度用完、登录失效：新的起好就按事实拼，不再等", async () => {
  for (const current of ["quota_exhausted", "login_expired"] satisfies CurrentCondition[]) {
    const world = await worldAt("starting_next");
    world.tick(current);
    world.runNext();
    expect(world.registry.replacement).toMatchObject({ stage: "requesting_handoff", onFacts: true, currentAsked: false });
    expect(world.pending).toEqual([{ type: "assemble_facts", replacementId: "r1" }]);
  }
});

it("正在换时不再触发：等完以后每一步再点都被拒，不起第二个，登记不变", async () => {
  for (const stage of ["starting_next", "requesting_handoff", "verifying_takeover", "swapping"] as const) {
    const world = await worldAt(stage);
    const before = world.registry;
    for (const onFacts of [false, true]) {
      expect(world.feed(replaceRequest("r2", onFacts))).toMatchObject({ refused: "in_progress", actions: [] });
    }
    expect(world.registry).toEqual(before);
    world.settle();
    expectReplaced(world);
  }
});

it("旧的停在提问框上、一直不答，选了按事实换：不请它写单，也换得成", async () => {
  const world = await createWorld();
  world.muted.add("ask_handoff");
  world.blocked.add(FIRST);
  world.feed(replaceRequest("r1", true));
  world.runPending();
  world.tick("waiting_for_answer");
  world.runPending();
  expectReplaced(world);
  expect(world.registry.lastHandoff).toEqual({ origin: "facts", body: { by: "backend" } });
});

it("旧的写单时额度用完，到期限：改按事实拼，不要求它说完，走到换成", async () => {
  const world = await worldAt("requesting_handoff");
  world.muted.add("ask_handoff");
  world.runPending();
  world.tickAtDeadline("quota_exhausted");
  expect(world.registry.replacement).toMatchObject({ onFacts: true, deadlineAt: world.now + LIMITS.stepMs });
  world.tick("quota_exhausted");
  world.runPending();
  world.tick("quota_exhausted");
  world.runPending();
  expectReplaced(world);
  expect(world.registry.lastHandoff).toMatchObject({ origin: "facts" });
  expect(world.pushes).toEqual([]);
});

it("旧的自己交了单：核对都过了，它这一轮没说完就不转正，说完才转", async () => {
  const world = await worldAt("verifying_takeover");
  world.runPending();
  for (const current of ["answering", "waiting_for_answer", "unreadable"] satisfies CurrentCondition[]) world.tick(current);
  expect(world.stage).toBe("verifying_takeover");
  world.tick("idle");
  expect(world.stage).toBe("swapping");
});

it("旧的交完单、收尾没说完就额度用完：到期限也换得成，用的还是它自己写的那份", async () => {
  const world = await worldAt("verifying_takeover");
  world.runPending();
  world.tickAtDeadline("quota_exhausted");
  world.runPending();
  expectReplaced(world);
  expect(world.registry.lastHandoff).toEqual({ origin: "current", body: { by: FIRST } });
});

it("接手单没过、确认没过、试探码不对：都不往下走；期限内补上就行", async () => {
  const world = await worldAt("requesting_handoff");
  world.pending = [];
  world.feed({ type: "handoff_submitted", replacementId: "r1", body: "缺一格", passed: false });
  expect(world.stage).toBe("requesting_handoff");
  world.feed({ type: "handoff_submitted", replacementId: "r1", body: "补齐了", passed: true });
  expect(world.stage).toBe("verifying_takeover");
  const [confirm, probe] = [world.perform(), world.perform()];
  world.feed({ type: "takeover_confirmed", replacementId: "r1", body: "漏认一个组", passed: false });
  world.feed({ type: "probe_answered", replacementId: "r1", code: "probe-wrong" });
  world.tick("idle");
  expect(world.stage).toBe("verifying_takeover");
  for (const reply of [confirm, probe]) if (reply !== null) world.feed(reply);
  world.tick("idle");
  expect(world.stage).toBe("swapping");
});

it("start 只有起新的和换过去：不做三样核对，任期加一，存着的消息和后台消息归它", async () => {
  const world = await worldWithDeadCoordinator();
  const notices = [{ id: "report:wg-1160:7", body: { summary: "#1160 交差了" }, batchId: null }];
  const lastHandoff = { origin: "current", body: { 承诺: "none" } } as const;
  world.registry = { ...world.registry, notices, lastHandoff };
  world.receive("对接是不是挂了？**在不在**");
  const started = world.feed(startRequest("s1"));
  expect(started.refused).toBeNull();
  expect(started.actions).toMatchObject([{ type: "start_candidate", replacementId: "s1" }]);
  expect(world.registry.replacement).toMatchObject({ id: "s1", kind: "start", stage: "starting_next" });
  world.muted.add("ask_handoff").add("assemble_facts").add("request_confirmation").add("send_probe");
  world.settle();
  expect(world.registry).toMatchObject({ replacement: null, current: { terminalId: STARTED, term: 2, gone: false }, notices, lastHandoff });
  expect(world.received(STARTED)).toEqual(["you_are_coordinator", "对接是不是挂了？**在不在**"]);
});

it("现任已经死了点「换新」：每一步都跟 start 一样，不做三样核对，任期加一", async () => {
  const [replaced, started] = [await worldWithDeadCoordinator(), await worldWithDeadCoordinator()];
  const requested = [replaced.feed(replaceRequest("s1")), started.feed(startRequest("s1"))];
  expect(requested[0]).toEqual(requested[1]);
  expect(replaced.registry.replacement).toMatchObject({ kind: "start", reason: "no_coordinator", stage: "starting_next" });
  for (const world of [replaced, started]) {
    world.muted.add("ask_handoff").add("assemble_facts").add("request_confirmation").add("send_probe");
    world.settle();
  }
  expect(replaced.registry).toEqual(started.registry);
  expect(replaced.registry).toMatchObject({ replacement: null, current: { terminalId: STARTED, term: 2, gone: false } });
});

it("start 起这个项目的第一个对接：是第 1 任", async () => {
  const world = await createWorld(emptyRegistry());
  expect(world.feed(startRequest("s1")).refused).toBeNull();
  world.settle();
  expect(world.registry).toMatchObject({ replacement: null, pendingClose: [], current: { terminalId: STARTED, term: 1 }, recentTerminalIds: [STARTED] });
});

it("现任活着：start 被拒，什么都没起", async () => {
  const world = await createWorld();
  const before = world.registry;
  expect(world.feed(startRequest("s1", true))).toMatchObject({ refused: "current_alive", actions: [] });
  expect(world.registry).toEqual(before);
});

it("位子只有一个：换新进行中来 start、start 进行中来换新或再来 start，后来的都被拒", async () => {
  for (const stage of ["waiting_idle", "starting_next", "requesting_handoff", "verifying_takeover", "swapping"] as const) {
    const world = await worldAt(stage);
    const before = world.registry;
    expect(world.feed(startRequest("s1"))).toMatchObject({ refused: "in_progress", actions: [] });
    expect(world.registry).toEqual(before);
  }
  const starting = await worldWithDeadCoordinator();
  starting.feed(startRequest("s1"));
  const before = starting.registry;
  for (const late of [replaceRequest("r1"), replaceRequest("r1", true), startRequest("s2")]) {
    expect(starting.feed(late)).toMatchObject({ refused: "in_progress", actions: [] });
  }
  expect(starting.registry).toEqual(before);
  starting.settle();
  expect([...starting.alive]).toEqual([STARTED]);
});

it("start 起到一半重启：按编号收掉候选，位子空出来，能再起", async () => {
  const world = await worldWithDeadCoordinator();
  world.feed(startRequest("s1"));
  world.perform();
  expect(world.restart().actions).toContainEqual({ type: "close_candidate", replacementId: "s1", terminalId: null });
  world.settle();
  expect(world.stage).toBeNull();
  expect([...world.alive]).toEqual([]);
  expect(world.feed(startRequest("s2")).refused).toBeNull();
  world.settle();
  expect(world.registry.current).toMatchObject({ terminalId: candidateOf("s2"), term: 2 });
});

it("start 转正前发现现任又活着：不转正，收掉候选，它还是对接", async () => {
  const world = await worldWithDeadCoordinator();
  world.feed(startRequest("s1"));
  world.alive.add(FIRST);
  world.settle();
  expect(world.registry).toMatchObject({ replacement: null, pendingClose: [], current: { terminalId: FIRST, term: 1, gone: false } });
  expect(world.registry.lastFailure).toMatchObject({ stage: "starting_next", code: "current_alive" });
  expect([...world.alive]).toEqual([FIRST]);
  expect(world.trace).toEqual([`close ${STARTED}`]);
});
