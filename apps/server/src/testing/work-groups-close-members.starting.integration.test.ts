// 验收补充：起真后台，关人要用的「正在起」名单和对话编号定位器，按单回收和定时巡检两条路都得递到。
// 假 git 场景（CloseScene）和能起人的假设备（WiringCore）套在同一个假 herdr-core 上，不碰真终端。
import { ConversationSessionIdSchema } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { RunningServer } from "../index.ts";
import { reapIssueSafe } from "../service/work-group-service-orchestration.ts";
import { LOCAL_CORE_ID } from "./work-group-core-test-fixture.ts";
import { createMemoryBoard } from "./work-group-memory-board-test-fixture.ts";
import { spawn, spawnOk, workerBody } from "./work-group-spawn-test-fixture.ts";
import { WiringCore } from "./work-group-wiring-core-test-fixture.ts";
import { AGY_MODELS, binding, boot, call, createHarness, okJson, onCleanup, report, runCleanups } from "./work-groups-805-test-fixture.ts";
import { closedRecords } from "./work-groups-close-members-record-test-fixture.ts";
import { CloseScene, GROUP_ID, LEAD, TICKET } from "./work-groups-close-members-test-fixture.ts";

afterEach(runCleanups);

const PROMPT = "Implement step 1.";
const SESSION = "0f0e0d0c-1111-4222-8333-444455556666";
const locator: SessionLocatorPort = {
  locate: ({ provider }) => Promise.resolve({ kind: "located", session: { provider, sessionId: ConversationSessionIdSchema.parse(SESSION), filePath: "/srv/known.jsonl", fullFilePath: null, fileExists: true } }),
};

/**
 * 起真后台，组里有一个做完了单子的闲人 m1:t11。起后台那一刻他还忙着（开机那轮巡检关不了他），起完才闲下来。
 * 送任务卡在 `release` 上；清理不歇气，下一轮巡检立刻再看。
 */
async function openScene() {
  const scene = new CloseScene();
  scene.tree("101-starting");
  await scene.member("m1:t11", { labelTicket: TICKET, stagedTicket: TICKET, cwd: "/srv/home" });
  scene.setFacts("m1:t11", { argv: ["claude"], status: { state: "working", app: "claude-code" } });
  await scene.seed();

  const delivery = { to: "", release: (): void => undefined };
  const gate = new Promise<void>((resolve) => { delivery.release = resolve; });
  const wiring = new WiringCore(scene.core);
  const repos = scene.ports().client;
  const client: HerdrClientPort = {
    ...wiring.client,
    listTerminals: (all) => repos.listTerminals(all),
    setTerminalLabels: (params) => repos.setTerminalLabels?.(params) ?? Promise.reject(new Error("scene has no terminal.set_labels")),
    // 只有问合没合入、和点到场景目录的命令归假 git；起人前的设备核对归假设备。
    execOnMachine: (params) => (params.argv.includes("--head") || params.argv.some((arg) => arg.startsWith(scene.root)) ? repos.execOnMachine(params) : wiring.client.execOnMachine(params)),
  };
  const dispatch: HerdrDispatchPort = {
    ...wiring.dispatch,
    sendToTerminal: async (params) => {
      if (params.text.includes(PROMPT)) { delivery.to = params.terminal; await gate; }
      return wiring.dispatch.sendToTerminal(params);
    },
  };
  const { root } = await createHarness();
  const toml = [AGY_MODELS, "[limits]", "gc_sweep_gap_seconds = 0", binding(LOCAL_CORE_ID, "agy-helium", "agy_swap", "1")].join("\n");
  const { server } = await boot({ core: scene.core, root }, `${toml}\n`, { client, dispatch }, { sessionLocator: locator });
  // 排在停后台前面：没走到放行那一步就失败了，也别让停后台干等。
  onCleanup(delivery.release);
  await vi.waitFor(() => { expect(scene.notices("m1:t11")).toHaveLength(1); });
  scene.setFacts("m1:t11", { argv: ["claude"], status: { state: "done", app: "claude-code" } });
  return { scene, server, delivery };
}

/** 派一个同单的工人，停在「任务还没送到」；此刻他看着是个闲人。 */
async function startWorker({ scene, server, delivery }: Awaited<ReturnType<typeof openScene>>) {
  const spawned = spawn(server, GROUP_ID, workerBody({ machine: "m1", name: "wk-starting", ticket: TICKET, prompt: PROMPT }));
  await vi.waitFor(() => { expect(delivery.to).not.toBe(""); });
  scene.setFacts(delivery.to, { status: { state: "idle" } });
  return { finish: async () => { delivery.release(); spawnOk(await spawned, "spawn"); } };
}

async function leadDone(server: RunningServer): Promise<void> {
  const body = { kind: "done", summary: "done", links: ["https://example.com/pull/701"], evidence: "merged", issueNumber: TICKET };
  okJson(await report(server, GROUP_ID, LEAD, 1, body), "lead done");
}

/** 跑一整轮定时巡检。 */
async function patrol(server: RunningServer): Promise<void> {
  okJson(await call(server, "POST", "/work-groups/wait-all", { timeoutSeconds: 1, includeMainAhead: false }), "patrol");
}

const PATHS = [{ route: "按单回收", trigger: leadDone }, { route: "定时巡检", trigger: patrol }];

it.each(PATHS)("$route：他还在起，不关他，同单别的闲人照关", async ({ trigger }) => {
  const env = await openScene();
  const worker = await startWorker(env);

  await trigger(env.server);

  await vi.waitFor(async () => { expect(await env.scene.live()).not.toContain("t11"); });
  expect(await env.scene.live()).toContain(env.delivery.to);
  await worker.finish();
});

it.each(PATHS)("$route：关人时后台找得到的对话编号记进花名册", async ({ trigger }) => {
  const { scene, server } = await openScene();

  await trigger(server);

  await vi.waitFor(() => { expect(JSON.stringify(closedRecords(scene.rosterText(), "m1:t11"))).toContain(SESSION); });
});

// 经真后台时，报做完还会带起一轮巡检、抢在按单回收前面关人，盖住了这一行：直接调那个函数。
it("报做完触发的回收自己也找对话编号", async () => {
  const scene = new CloseScene();
  scene.tree("101-reap-only");
  await scene.member("m1:t11", { labelTicket: TICKET, stagedTicket: TICKET, cwd: "/srv/home" });
  scene.setFacts("m1:t11", { argv: ["claude"], status: { state: "done", app: "claude-code" } });
  await scene.seed();
  const { client, dispatch } = scene.ports();
  const board = createMemoryBoard(client);
  onCleanup(board.close);
  const options = { herdrClient: client, herdrDispatch: dispatch, boardService: board.boardService, store: board.store, sessionLocator: locator, configVersion: "0".repeat(64), logger: createNoopLogger() };

  await reapIssueSafe(options, () => new Date(), new Set(), GROUP_ID, TICKET);

  expect(JSON.stringify(closedRecords(scene.rosterText(), "m1:t11"))).toContain(SESSION);
});
