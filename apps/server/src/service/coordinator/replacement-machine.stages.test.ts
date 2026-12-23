// #1290 的阶段表：每一格一条。事件和动作有哪几种，见 replacement-machine-test-fixture.ts 开头。
import { expect, it } from "vitest";
import {
  candidateOf, createWorld, FIRST, LAUNCH, LIMITS, probeCodeOf, replaceRequest, worldAt, worldWaitingAgain,
  type AdvanceResult, type CurrentCondition, type CoordinatorWorld, type ReplacementAction, type Stage,
} from "./replacement-machine-test-fixture.ts";

const NEXT = candidateOf("r1");
const DAY = 86_400_000;
type ActionType = ReplacementAction["type"];

/** 三样核对都过了，只差旧的把这一轮说完。 */
async function onlyTurnMissing(): Promise<CoordinatorWorld> {
  const world = await worldAt("verifying_takeover");
  world.runPending();
  return world;
}
/** 要接手单时到了期限，正在退回，候选还没收掉。 */
async function rollingBack(): Promise<CoordinatorWorld> {
  const world = await worldAt("requesting_handoff");
  world.pending = [];
  world.tickAtDeadline("answering");
  return world;
}
const at = (stage: Exclude<Stage, "rolling_back">) => (): Promise<CoordinatorWorld> => worldAt(stage);
const restart = (world: CoordinatorWorld): AdvanceResult => world.restart();
const deadline = (current: CurrentCondition) => (world: CoordinatorWorld): AdvanceResult => world.tickAtDeadline(current);
const seen = (current: CurrentCondition) => (world: CoordinatorWorld): AdvanceResult => world.tick(current);
const aDayLater = (world: CoordinatorWorld): AdvanceResult => world.tick("idle", DAY);
const oldDies = (world: CoordinatorWorld): AdvanceResult => world.die(FIRST);
const nextDies = (world: CoordinatorWorld): AdvanceResult => world.die(NEXT);
const nextNeverComesUp = (world: CoordinatorWorld): AdvanceResult => world.feed({ type: "candidate_start_failed", replacementId: "r1" });

interface Cell {
  readonly cell: string;
  readonly from: () => Promise<CoordinatorWorld>;
  readonly act: (world: CoordinatorWorld) => AdvanceResult;
  /** null：位子空出来了。 */
  readonly stage: Stage | null;
  /** 这一下必须发出的动作。 */
  readonly emits: readonly ActionType[];
  /** 这一下绝不能发出的动作。 */
  readonly never: readonly ActionType[];
}
const CLOSES_OLD: readonly ActionType[] = ["revoke_credential", "close_previous"];
const SWAP_WORK: readonly ActionType[] = ["revoke_credential", "disconnect_wait", "switch_labels"];

const TABLE: readonly Cell[] = [
  { cell: "waiting_idle · 后台重启：接着等", from: at("waiting_idle"), act: restart, stage: "waiting_idle", emits: [], never: ["start_candidate", "push", ...CLOSES_OLD] },
  { cell: "waiting_idle · 到期限：不换，不推手机", from: at("waiting_idle"), act: deadline("answering"), stage: null, emits: [], never: ["start_candidate", "push", ...CLOSES_OLD] },
  { cell: "waiting_idle · 旧的死了：往下走", from: at("waiting_idle"), act: oldDies, stage: "starting_next", emits: ["start_candidate"], never: ["push"] },
  { cell: "waiting_idle · 新的死了：还没起，什么都不变", from: at("waiting_idle"), act: nextDies, stage: "waiting_idle", emits: [], never: ["start_candidate", "close_candidate", "push"] },
  { cell: "waiting_idle · 到上限以前额度用完：当场按事实拼，往下走", from: at("waiting_idle"), act: seen("quota_exhausted"), stage: "starting_next", emits: ["start_candidate"], never: ["push"] },
  { cell: "waiting_idle · 到上限以前登录失效：当场按事实拼，往下走", from: at("waiting_idle"), act: seen("login_expired"), stage: "starting_next", emits: ["start_candidate"], never: ["push"] },
  { cell: "waiting_idle（新的已起好）· 后台重启：接着等，新的留着", from: worldWaitingAgain, act: restart, stage: "waiting_idle", emits: [], never: ["start_candidate", "close_candidate", "ask_handoff", "push"] },
  { cell: "waiting_idle（新的已起好）· 到上限：收掉新的，不推手机", from: worldWaitingAgain, act: deadline("answering"), stage: "rolling_back", emits: ["close_candidate"], never: ["push", "ask_handoff", ...CLOSES_OLD] },
  { cell: "waiting_idle（新的已起好）· 旧的死了：按事实拼，不起第二个", from: worldWaitingAgain, act: oldDies, stage: "requesting_handoff", emits: ["assemble_facts"], never: ["start_candidate", "ask_handoff", "close_candidate", "push"] },
  { cell: "waiting_idle（新的已起好）· 新的死了：退回", from: worldWaitingAgain, act: nextDies, stage: "rolling_back", emits: ["push"], never: ["start_candidate", ...CLOSES_OLD] },
  { cell: "waiting_idle（新的已起好）· 额度用完：当场按事实拼，不起第二个", from: worldWaitingAgain, act: seen("quota_exhausted"), stage: "requesting_handoff", emits: ["assemble_facts"], never: ["start_candidate", "ask_handoff", "close_candidate", "push"] },
  { cell: "starting_next · 后台重启：退回", from: at("starting_next"), act: restart, stage: "rolling_back", emits: ["close_candidate"], never: ["start_candidate", ...CLOSES_OLD] },
  { cell: "starting_next · 到期限：退回", from: at("starting_next"), act: deadline("idle"), stage: "rolling_back", emits: ["close_candidate", "push"], never: CLOSES_OLD },
  { cell: "starting_next · 旧的死了：接着起，不起第二个", from: at("starting_next"), act: oldDies, stage: "starting_next", emits: [], never: ["start_candidate", "close_candidate", "push"] },
  { cell: "starting_next · 新的死了：退回", from: at("starting_next"), act: nextNeverComesUp, stage: "rolling_back", emits: ["close_candidate", "push"], never: CLOSES_OLD },
  { cell: "requesting_handoff · 后台重启：退回", from: at("requesting_handoff"), act: restart, stage: "rolling_back", emits: ["close_candidate"], never: ["ask_handoff", ...CLOSES_OLD] },
  { cell: "requesting_handoff · 到期限、额度用完：按事实拼，接着走", from: at("requesting_handoff"), act: deadline("quota_exhausted"), stage: "requesting_handoff", emits: ["assemble_facts"], never: ["close_candidate", "push"] },
  { cell: "requesting_handoff · 到期限、登录失效：按事实拼，接着走", from: at("requesting_handoff"), act: deadline("login_expired"), stage: "requesting_handoff", emits: ["assemble_facts"], never: ["close_candidate", "push"] },
  { cell: "requesting_handoff · 到期限、都不是（还在答）：退回", from: at("requesting_handoff"), act: deadline("answering"), stage: "rolling_back", emits: ["close_candidate", "push"], never: ["assemble_facts", ...CLOSES_OLD] },
  { cell: "requesting_handoff · 到期限、都不是（停在框上）：退回", from: at("requesting_handoff"), act: deadline("waiting_for_answer"), stage: "rolling_back", emits: ["close_candidate", "push"], never: ["assemble_facts", ...CLOSES_OLD] },
  { cell: "requesting_handoff · 旧的死了：按事实拼，接着走", from: at("requesting_handoff"), act: oldDies, stage: "requesting_handoff", emits: ["assemble_facts"], never: ["close_candidate", "push"] },
  { cell: "requesting_handoff · 新的死了：退回", from: at("requesting_handoff"), act: nextDies, stage: "rolling_back", emits: ["push"], never: CLOSES_OLD },
  { cell: "verifying_takeover · 后台重启：退回", from: onlyTurnMissing, act: restart, stage: "rolling_back", emits: ["close_candidate"], never: CLOSES_OLD },
  { cell: "verifying_takeover · 到期限、只差旧的说完、额度用完：按事实换成", from: onlyTurnMissing, act: deadline("quota_exhausted"), stage: "swapping", emits: ["revoke_credential"], never: ["close_candidate", "push"] },
  { cell: "verifying_takeover · 到期限、只差旧的说完、登录失效：按事实换成", from: onlyTurnMissing, act: deadline("login_expired"), stage: "swapping", emits: ["revoke_credential"], never: ["close_candidate", "push"] },
  { cell: "verifying_takeover · 到期限、只差旧的说完、它还在说：退回", from: onlyTurnMissing, act: deadline("answering"), stage: "rolling_back", emits: ["close_candidate", "push"], never: CLOSES_OLD },
  { cell: "verifying_takeover · 到期限、核对没过：额度用完也退回", from: at("verifying_takeover"), act: deadline("quota_exhausted"), stage: "rolling_back", emits: ["close_candidate", "push"], never: CLOSES_OLD },
  { cell: "verifying_takeover · 旧的死了、核对没做完：接着走", from: at("verifying_takeover"), act: oldDies, stage: "verifying_takeover", emits: [], never: ["close_candidate", "push"] },
  { cell: "verifying_takeover · 旧的死了、只差它说完：换成", from: onlyTurnMissing, act: oldDies, stage: "swapping", emits: ["revoke_credential"], never: ["close_candidate", "push"] },
  { cell: "verifying_takeover · 新的死了：退回", from: at("verifying_takeover"), act: nextDies, stage: "rolling_back", emits: ["push"], never: CLOSES_OLD },
  { cell: "swapping · 后台重启：接着做", from: at("swapping"), act: restart, stage: "swapping", emits: SWAP_WORK, never: ["close_candidate", "push"] },
  { cell: "swapping · 过了一天：一直重试", from: at("swapping"), act: aDayLater, stage: "swapping", emits: SWAP_WORK, never: ["close_candidate", "push"] },
  { cell: "swapping · 旧的死了：正常，接着做", from: at("swapping"), act: oldDies, stage: "swapping", emits: [], never: ["close_candidate", "push"] },
  { cell: "swapping · 新的死了：当场结束，报「没有对接」", from: at("swapping"), act: nextDies, stage: null, emits: ["push"], never: ["start_candidate", "close_candidate"] },
  { cell: "rolling_back · 后台重启：接着收，不再推一次", from: rollingBack, act: restart, stage: "rolling_back", emits: ["close_candidate"], never: ["push", ...CLOSES_OLD] },
  { cell: "rolling_back · 过了一天：一直重试，不再推一次", from: rollingBack, act: aDayLater, stage: "rolling_back", emits: ["close_candidate"], never: ["push", ...CLOSES_OLD] },
  { cell: "rolling_back · 旧的死了：报「没有对接」，候选照收", from: rollingBack, act: oldDies, stage: "rolling_back", emits: ["push"], never: CLOSES_OLD },
];

it.each(TABLE)("阶段表 · $cell", async ({ from, act, stage, emits, never }) => {
  const world = await from();
  const emitted = act(world).actions.map((action) => action.type);
  expect(world.stage).toBe(stage);
  expect(emitted).toEqual(expect.arrayContaining([...emits]));
  expect(emitted.filter((type) => never.includes(type))).toEqual([]);
});

it("阶段表 · rolling_back · 新的死了：正常，退完旧的照常当对接", async () => {
  const world = await rollingBack();
  world.die(NEXT);
  world.settle();
  expect(world.stage).toBeNull();
  expect(world.registry.current).toMatchObject({ terminalId: FIRST, term: 1, gone: false });
  expect(world.pushes).toEqual([{ type: "push", code: "replacement_failed", stage: "requesting_handoff", reason: "timed_out" }]);
});

it("阶段表 · starting_next · 旧的死了：新的起好就按事实拼，不请死了的写单，走到换成", async () => {
  const world = await worldAt("starting_next");
  world.die(FIRST);
  world.runNext();
  expect(world.pending).toEqual([{ type: "assemble_facts", replacementId: "r1" }]);
  world.settle();
  expect(world.registry).toMatchObject({ replacement: null, current: { terminalId: NEXT, term: 2 }, lastHandoff: { origin: "facts" } });
});

it("阶段表 · 做什么：六步照次序走，每步的动作都指着对的终端", async () => {
  const world = await createWorld();
  expect(world.feed(replaceRequest("r1"))).toMatchObject({ actions: [], refused: null });
  expect(world.stage).toBe("waiting_idle");
  expect(world.tick("answering").actions).toEqual([]);
  expect(world.tick("idle").actions).toEqual([{ type: "start_candidate", replacementId: "r1", launch: LAUNCH }]);
  expect(world.registry.replacement).toMatchObject({ id: "r1", stage: "starting_next", candidate: null });
  world.runNext();
  expect(world.pending).toEqual([{ type: "ask_handoff", replacementId: "r1", terminalId: FIRST }]);
  world.runNext();
  expect(world.pending).toEqual(expect.arrayContaining([
    { type: "request_confirmation", replacementId: "r1", terminalId: NEXT },
    { type: "send_probe", replacementId: "r1", terminalId: NEXT, code: probeCodeOf("r1") },
  ]));
  world.reach("swapping");
  expect(world.pending).toEqual(expect.arrayContaining([
    { type: "revoke_credential", terminalId: FIRST },
    { type: "disconnect_wait", terminalId: FIRST },
    { type: "switch_labels", replacementId: "r1", from: FIRST, to: NEXT },
  ]));
  world.settle();
  expect(world.registry).toMatchObject({ replacement: null, pendingClose: [], lastHandoff: { origin: "current", body: { by: FIRST } } });
  expect([...world.alive]).toEqual([NEXT]);
});

it("阶段表 · 期限：差 1 毫秒不算到，正好到就算；中间三步各从进来时算起", async () => {
  for (const stage of ["starting_next", "requesting_handoff", "verifying_takeover"] as const) {
    const world = await worldAt(stage);
    expect(world.registry.replacement?.deadlineAt).toBe(world.now + LIMITS.stepMs);
    world.pending = [];
    world.tickAtDeadline("answering", 1);
    expect(world.stage).toBe(stage);
    world.tickAtDeadline("answering");
    expect(world.stage).toBe("rolling_back");
    expect(world.registry.retryNotBefore).toBe(world.now + LIMITS.retryAfterMs);
  }
});
