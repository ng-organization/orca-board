// 埋错时发现预写测试没点名的地方：迟到的、别次的回话，发送失败以后什么时候再发，换过去的三件事缺一不可。
import { expect, it } from "vitest";
import {
  candidateOf, createWorld, emptyRegistry, FIRST, LAUNCH, LIMITS, replaceRequest, startRequest, worldAt,
  type AdvanceResult, type CoordinatorWorld, type ReplacementAction,
} from "./replacement-machine-test-fixture.ts";

const NEXT = candidateOf("r1");
const typesOf = (result: AdvanceResult): readonly string[] => result.actions.map((action) => action.type);

async function worldWithDeadCoordinator(): Promise<CoordinatorWorld> {
  const world = await createWorld();
  world.die(FIRST);
  world.runPending();
  return world;
}

it("换过去的三件事：吊销、断开等待、换标签，哪件没做完都不算换完，每次都重试没做完的那件", async () => {
  for (const unfinished of ["revoke_credential", "disconnect_wait", "switch_labels"] satisfies ReplacementAction["type"][]) {
    const world = await worldAt("swapping");
    world.muted.add(unfinished);
    world.settle();
    expect(world.stage).toBe("swapping");
    const retried = typesOf(world.tick()).filter((type) => ["revoke_credential", "disconnect_wait", "switch_labels"].includes(type));
    expect(retried).toEqual([unfinished]);
    world.muted.clear();
    world.settle();
    expect(world.stage).toBeNull();
  }
});

it("断开的是别的终端的等待：不算断开旧的", async () => {
  const world = await worldAt("swapping");
  world.feed({ type: "wait_disconnected", terminalId: "m1:stranger" });
  expect(world.registry.replacement?.waitDisconnected).toBe(false);
});

it("第一个对接没有旧的可断开、可吊销：换过去只剩换标签", async () => {
  const world = await createWorld(emptyRegistry());
  world.feed(startRequest("s1"));
  world.runNext();
  expect(world.stage).toBe("swapping");
  expect(world.pending).toEqual([{ type: "switch_labels", replacementId: "s1", from: null, to: candidateOf("s1") }]);
});

it("旧的凭证没吊销就报关掉了：不从待关清单里拿走；吊销只算到那一个终端头上", async () => {
  const world = await worldAt("swapping");
  world.feed({ type: "previous_closed", terminalId: FIRST });
  world.feed({ type: "credential_revoked", terminalId: "m1:stranger" });
  expect(world.registry.pendingClose).toMatchObject([{ terminalId: FIRST, credentialRevoked: false }]);
});

it("上一次换新迟到的回话：起不来、收掉了、现任死没死，都不影响这一次", async () => {
  const starting = await worldAt("starting_next");
  starting.feed({ type: "candidate_start_failed", replacementId: "r0" });
  expect(starting.stage).toBe("starting_next");

  const rollingBack = await worldAt("starting_next");
  rollingBack.tickAtDeadline("idle");
  rollingBack.feed({ type: "candidate_closed", replacementId: "r0" });
  expect(rollingBack.stage).toBe("rolling_back");

  const checking = await worldWithDeadCoordinator();
  checking.feed(startRequest("s1"));
  checking.runNext();
  for (const alive of [true, false]) checking.feed({ type: "current_checked", replacementId: "s0", alive });
  checking.feed({ type: "candidate_start_failed", replacementId: "s1" });
  expect(checking.registry).toMatchObject({ replacement: { id: "s1", stage: "starting_next" }, current: { terminalId: FIRST, gone: true } });
});

it("上一次换新迟到的接手单、确认、试探、换标签：都不算到这一次头上", async () => {
  const requesting = await worldAt("requesting_handoff");
  requesting.feed({ type: "handoff_submitted", replacementId: "r0", body: "上一次的", passed: true });
  expect(requesting.stage).toBe("requesting_handoff");
  const verifying = await worldAt("verifying_takeover");
  verifying.feed({ type: "takeover_confirmed", replacementId: "r0", body: "上一次的", passed: true });
  expect(verifying.registry.replacement?.confirmation).toBeNull();
  const swapping = await worldAt("swapping");
  swapping.feed({ type: "labels_switched", replacementId: "r0" });
  expect(swapping.registry.replacement?.labelsSwitched).toBe(false);
});

it("还在请旧的写单，后台拼的那份不算；改成按事实拼以后，旧的迟交的也不算", async () => {
  const world = await worldAt("requesting_handoff");
  world.pending = [];
  world.feed({ type: "facts_assembled", replacementId: "r1", body: "没请就拼的" });
  expect(world.stage).toBe("requesting_handoff");
  world.tickAtDeadline("quota_exhausted");
  world.feed({ type: "handoff_submitted", replacementId: "r1", body: "迟到的", passed: true });
  expect(world.stage).toBe("requesting_handoff");
  world.runPending();
  expect(world.registry.lastHandoff).toEqual({ origin: "facts", body: { by: "backend" } });
});

it("旧的写单写到快到期限才死：按事实拼有完整的一段时间；一直拼不出来照样退回", async () => {
  const world = await worldAt("requesting_handoff");
  world.pending = [];
  world.tickAtDeadline("answering", 1);
  world.die(FIRST);
  expect(world.registry.replacement?.deadlineAt).toBe(world.now + LIMITS.stepMs);
  world.pending = [];
  world.tickAtDeadline("quota_exhausted");
  expect(world.stage).toBe("rolling_back");
});

it("写单、核对时额度用完但没到期限：接着等旧的，不提前改按事实换", async () => {
  for (const stage of ["requesting_handoff", "verifying_takeover"] as const) {
    const world = await worldAt(stage);
    world.pending = [];
    world.tick("quota_exhausted");
    expect(world.registry.replacement).toMatchObject({ stage, onFacts: false });
  }
});

it("期限只由定时查看来判：过了期限才到的接手单照收，来一条消息不会触发退回", async () => {
  const world = await worldAt("requesting_handoff");
  world.now += LIMITS.stepMs;
  world.receive("还在换吗？");
  expect(world.stage).toBe("requesting_handoff");
  world.runNext();
  expect(world.stage).toBe("verifying_takeover");
});

it("start 核对现任死没死，一直没回话：到期限退回，不转正", async () => {
  const world = await worldWithDeadCoordinator();
  world.feed(startRequest("s1"));
  world.runNext();
  world.pending = [];
  world.tickAtDeadline("idle");
  expect(world.registry).toMatchObject({ replacement: { stage: "rolling_back" }, lastFailure: { stage: "starting_next", code: "timed_out" }, current: { terminalId: FIRST } });
});

it("没发进去的，下一次定时查看才再发：来了新消息、别的迟到回话，都不提前重发", async () => {
  const world = await createWorld();
  world.blocked.add(FIRST);
  world.receive("第一条");
  world.runPending();
  world.blocked.clear();
  world.receive("第二条");
  world.receive("第一条");
  world.feed({ type: "delivery_confirmed", id: "id of 不认识的" });
  world.feed({ type: "delivery_confirmed", id: "id of 第一条" });
  expect(world.pending).toEqual([]);
  expect(world.registry.messages.map((message) => message.text)).toEqual(["第一条", "第二条"]);
  expect(typesOf(world.tick())).toEqual(["send_message"]);
  expect(typesOf(world.tick())).toEqual([]);
  world.runNext();
  expect(world.pending).toMatchObject([{ type: "send_message", text: "第二条" }]);
});

it("上报那边处理过的编号，当消息再来也不存", async () => {
  const world = await createWorld();
  world.registry = { ...world.registry, processedIds: { reports: ["id of 报过的"], others: [] } };
  world.receive("报过的");
  expect(world.registry.messages).toEqual([]);
});

it("正发给旧的那条，换成以后重启：查的是旧的收没收到，收到了就不再给新的", async () => {
  const world = await createWorld();
  world.receive("发给旧的");
  const [sending] = world.pending;
  world.pending = [];
  world.feed(replaceRequest("r1", true));
  world.reach("swapping");
  world.pending = [];
  expect(sending).toMatchObject({ type: "send_message", to: FIRST });
  expect(world.restart().actions).toContainEqual({ type: "check_delivery", to: FIRST, id: "id of 发给旧的" });
  world.feed({ type: "delivery_confirmed", id: "id of 发给旧的" });
  world.settle();
  expect(world.received(NEXT)).toEqual(["you_are_coordinator"]);
});

it("没有活的对接时不发消息，先留着", async () => {
  const world = await worldWithDeadCoordinator();
  world.receive("有人吗？");
  expect(world.pending).toEqual([]);
  expect(typesOf(world.tick())).toEqual([]);
  expect(world.registry.messages).toHaveLength(1);
});

it("start 时才发现现任死了：记下来，推一次「没有对接」；start 没起来再报这次失败，不重复推", async () => {
  const world = await createWorld();
  world.alive.delete(FIRST);
  world.feed(startRequest("s1"));
  expect(world.registry.current).toMatchObject({ terminalId: FIRST, gone: true });
  world.pending = world.pending.filter((action) => action.type === "push");
  world.feed({ type: "candidate_start_failed", replacementId: "s1" });
  world.settle();
  expect(world.stage).toBeNull();
  expect(world.pushes).toEqual([
    { type: "push", code: "no_coordinator" },
    { type: "push", code: "replacement_failed", stage: "starting_next", reason: "candidate_start_failed" },
  ]);
});

it("推送：同一步换了个原因失败，再推一次", async () => {
  const world = await createWorld();
  world.feed(replaceRequest("r1"));
  world.reach("starting_next");
  world.pending = [];
  world.tickAtDeadline("idle");
  world.settle();
  world.feed(replaceRequest("r2"));
  world.reach("starting_next");
  world.feed({ type: "candidate_start_failed", replacementId: "r2" });
  world.settle();
  expect(world.pushes).toMatchObject([{ reason: "timed_out" }, { reason: "candidate_start_failed" }]);
});

it("换成一次以后，上次失败和「几点以后才能再试」一起清掉", async () => {
  const world = await worldAt("starting_next");
  world.tickAtDeadline("idle");
  world.settle();
  expect(world.registry.retryNotBefore).not.toBeNull();
  world.feed(replaceRequest("r2"));
  world.settle();
  expect(world.registry).toMatchObject({ current: { term: 2 }, lastFailure: null, retryNotBefore: null });
});

it("候选起好的回话来两次：第二次什么都不改", async () => {
  const world = await worldWithDeadCoordinator();
  world.feed(startRequest("s1"));
  world.runNext();
  const before = world.registry;
  const again = world.feed({ type: "candidate_started", replacementId: "s1", terminalId: "m1:other", actual: LAUNCH, current: "idle" });
  expect(again.actions).toEqual([]);
  expect(world.registry).toEqual(before);
});

it("试探答对了、确认没过：旧的说完也不转正", async () => {
  const world = await worldAt("verifying_takeover");
  world.muted.add("request_confirmation");
  world.runPending();
  world.feed({ type: "takeover_confirmed", replacementId: "r1", body: "漏认一个组", passed: false });
  world.tick("idle");
  expect(world.registry.replacement).toMatchObject({ stage: "verifying_takeover", confirmation: null, probe: { answered: true } });
});

it("正在退回时，更早那任没关掉的照样接着关", async () => {
  const world = await createWorld();
  world.muted.add("close_previous");
  world.feed(replaceRequest("r1"));
  world.settle();
  world.feed(replaceRequest("r2"));
  world.reach("starting_next");
  world.tickAtDeadline("idle");
  expect(world.stage).toBe("rolling_back");
  expect(world.tick().actions).toContainEqual({ type: "close_previous", terminalId: FIRST });
});

it("两句交代都没发出去：先说「你现在是对接」，再说「这次没换成」", async () => {
  const world = await worldAt("swapping");
  world.blocked.add(NEXT);
  world.settle();
  world.muted.add("ask_handoff");
  world.feed(replaceRequest("r2"));
  world.reach("requesting_handoff");
  world.runPending();
  world.tickAtDeadline("answering");
  world.blocked.clear();
  world.settle();
  expect(world.received(NEXT)).toEqual(["you_are_coordinator", "not_replaced"]);
});

it("确认过了、试探码不对：旧的说完也不转正", async () => {
  const world = await worldAt("verifying_takeover");
  world.muted.add("send_probe");
  world.runPending();
  world.feed({ type: "probe_answered", replacementId: "r1", code: "probe-wrong" });
  world.tick("idle");
  expect(world.registry.replacement).toMatchObject({ stage: "verifying_takeover", confirmation: { body: { by: NEXT } }, probe: { answered: false } });
});

it("还没到那一步就来的确认、试探、换标签：不先记下来", async () => {
  const world = await worldAt("requesting_handoff");
  const before = world.registry;
  world.feed({ type: "takeover_confirmed", replacementId: "r1", body: "早了", passed: true });
  world.feed({ type: "probe_answered", replacementId: "r1", code: "probe-r1" });
  world.feed({ type: "labels_switched", replacementId: "r1" });
  expect(world.registry).toEqual(before);
});

it("start 核对现任的时候，新起的死了：退回，不转正", async () => {
  const world = await worldWithDeadCoordinator();
  world.feed(startRequest("s1"));
  world.runNext();
  world.die(candidateOf("s1"));
  expect(world.registry).toMatchObject({ replacement: { stage: "rolling_back" }, lastFailure: { stage: "starting_next", code: "candidate_gone" }, current: { terminalId: FIRST } });
});

it("收尾的动作只在定时查看和重启时重复：中间来一条消息，不跟着再发一遍", async () => {
  const world = await worldAt("swapping");
  const stored = world.feed({ type: "message_received", id: "msg-1", text: "换好了吗？" });
  expect(stored.actions).toEqual([]);
  expect(typesOf(world.tick())).toEqual(expect.arrayContaining(["revoke_credential", "disconnect_wait", "switch_labels"]));
});
