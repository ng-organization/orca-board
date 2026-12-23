// 对接登记的格式，和「谁是对接」。格式见 replacement-machine-test-fixture.ts 的 CoordinatorRegistry。
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  candidateOf, createWorld, emptyRegistry, FIRST, LAUNCH, LIMITS, loadCoordinatorModules, registryWithCurrent, replaceRequest, worldAt,
  type CoordinatorRegistry,
} from "./replacement-machine-test-fixture.ts";

const AT = 1_766_000_000_000;

/** 每一格都填上的一份：第 3 任正在换第 4 任，第 2 任还没关掉。 */
function fullRegistry(): CoordinatorRegistry {
  return {
    projectId: "repo:0123456789abcdef",
    current: { terminalId: "m1:t3", accountId: "account-a", term: 3, gone: false },
    pendingClose: [{ terminalId: "m1:t2", accountId: "account-c", term: 2, credentialRevoked: true }],
    recentTerminalIds: ["m1:t1", "m1:t2", "m1:t3"],
    replacement: {
      id: "r3", kind: "replace", reason: "nearly_full", stage: "verifying_takeover", deadlineAt: AT + 180_000, idleDeadlineAt: AT + 900_000,
      launch: { ...LAUNCH, effort: null }, limits: LIMITS, candidate: { terminalId: "m1:t4", accountId: "account-b" },
      onFacts: false, currentAsked: true,
      handoff: { origin: "current", body: { 承诺: ["今晚之前给一份「换新对接」的说明，还没动手。"], 待答: "none" } },
      confirmation: { body: [{ groupId: "wg-1192-a1b2c3", lead: "m1:t41" }] },
      probe: { code: "probe-r3", answered: false }, waitDisconnected: false, labelsSwitched: false,
    },
    lastHandoff: { origin: "facts", body: { 组和单: ["wg-1160-d4e5f6"] } },
    instructions: [{ id: "r2:not_replaced", code: "not_replaced", term: 3, sendingTo: null }],
    messages: [{ id: "msg-1", text: "先别合 #1190，等我看完\"样子图\"再说。\n——晚上回你", sendingTo: "m1:t3" }],
    notices: [{ id: "report:wg-1160:7", body: { kind: "report", seq: 7 }, batchId: "batch-1" }],
    processedIds: { reports: ["report:wg-1160:6"], others: ["msg-0"] },
    lastFailure: { stage: "starting_next", code: "candidate_mismatch", at: AT - 60_000 },
    lastDeferral: { current: "waiting_for_answer", at: AT - 90_000 },
    retryNotBefore: AT + 1_800_000,
    usage: { tokens: null, at: AT },
    thresholdTooHigh: { at: AT, tokensBefore: 369_275, swapAtTokens: 300_000 },
  };
}

it("登记的格式：每一格都填上的、一个对接都没有的，转成 JSON 再读回一格不差", async () => {
  const { CoordinatorRegistrySchema } = await loadCoordinatorModules();
  for (const registry of [fullRegistry(), registryWithCurrent(), emptyRegistry()]) {
    expect(CoordinatorRegistrySchema.parse(parseJson(JSON.stringify(registry), z.unknown()))).toStrictEqual(registry);
  }
});

it("登记的格式：阶段不认识、任期不是正整数、多一格、少一格，都读不进来", async () => {
  const { CoordinatorRegistrySchema } = await loadCoordinatorModules();
  const full = fullRegistry();
  const broken: readonly unknown[] = [
    { ...full, replacement: { ...full.replacement, stage: "handing_over" } },
    { ...full, current: { ...full.current, term: 0 } },
    { ...full, current: { ...full.current, term: 1.5 } },
    { ...full, secondReplacement: null },
    { ...full, pendingClose: undefined },
  ];
  for (const raw of broken) expect(() => CoordinatorRegistrySchema.parse(raw), JSON.stringify(raw)).toThrow();
});

it("谁是对接：现任、候选、待关的、前任、都不是，五种各答各的", async () => {
  const { coordinatorStanding } = await loadCoordinatorModules();
  const registry = fullRegistry();
  const answers = ["m1:t3", "m1:t4", "m1:t2", "m1:t1", "m1:stranger"].map((id) => coordinatorStanding(registry, id));
  expect(answers).toEqual(["current", "candidate", "pending_close", "former", "none"]);
  expect(coordinatorStanding(emptyRegistry(), FIRST)).toBe("none");
});

it("谁是对接：换成以后候选变现任，旧的先是待关的、关掉以后还认得出是前任", async () => {
  const { coordinatorStanding } = await loadCoordinatorModules();
  const world = await worldAt("verifying_takeover");
  const standings = (): readonly string[] => [FIRST, candidateOf("r1")].map((id) => coordinatorStanding(world.registry, id));
  expect(standings()).toEqual(["current", "candidate"]);
  world.reach("swapping");
  expect(standings()).toEqual(["pending_close", "current"]);
  world.settle();
  expect(world.registry.pendingClose).toEqual([]);
  expect(standings()).toEqual(["former", "current"]);
});

it("谁是对接：没换成的候选收掉以后，什么都不是", async () => {
  const { coordinatorStanding } = await loadCoordinatorModules();
  const world = await worldAt("verifying_takeover");
  world.restart();
  world.settle();
  expect(coordinatorStanding(world.registry, candidateOf("r1"))).toBe("none");
  expect(coordinatorStanding(world.registry, FIRST)).toBe("current");
});

it("登记的格式：只留最近 20 任的终端编号，任期照样一任加一", async () => {
  const world = await createWorld();
  const ids = [...Array(22).keys()].map((index) => `r${String(index + 1)}`);
  for (const id of ids) {
    world.feed(replaceRequest(id));
    world.settle();
  }
  expect(world.registry.current?.term).toBe(23);
  expect(world.registry.recentTerminalIds).toEqual(ids.slice(2).map(candidateOf));
});
