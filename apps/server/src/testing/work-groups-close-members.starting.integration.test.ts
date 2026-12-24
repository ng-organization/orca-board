// 验收补充：起真后台，派一个工人、任务还没送到时负责人报 done——后台要把「正在起」名单递给按单回收，这个人不关。
// 假 git 场景（CloseScene）和能起人的假设备（WiringCore）套在同一个假 herdr-core 上，不碰真终端。
import { afterEach, expect, it, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { LOCAL_CORE_ID } from "./work-group-core-test-fixture.ts";
import { spawn, spawnOk, workerBody } from "./work-group-spawn-test-fixture.ts";
import { WiringCore } from "./work-group-wiring-core-test-fixture.ts";
import { AGY_MODELS, binding, boot, createHarness, okJson, report, runCleanups } from "./work-groups-805-test-fixture.ts";
import { CloseScene, GROUP_ID, LEAD, TICKET } from "./work-groups-close-members-test-fixture.ts";

afterEach(runCleanups);

const PROMPT = "Implement step 1.";

it("单子合入时他还在起：不关他，同单别的闲人照关", async () => {
  const scene = new CloseScene();
  scene.tree("101-starting");
  await scene.member("m1:t11", { labelTicket: TICKET, stagedTicket: TICKET, cwd: "/srv/home" });
  // 起后台时他还忙着，开机那轮巡检关不了他。
  scene.setFacts("m1:t11", { status: { state: "working" } });
  await scene.seed();

  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let delivering = "";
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
      if (params.text.includes(PROMPT)) { delivering = params.terminal; await gate; }
      return wiring.dispatch.sendToTerminal(params);
    },
  };
  const { root } = await createHarness();
  const toml = [AGY_MODELS, binding(LOCAL_CORE_ID, "agy-helium", "agy_swap", "1")].join("\n");
  const { server } = await boot({ core: scene.core, root }, `${toml}\n`, { client, dispatch });
  await vi.waitFor(() => { expect(scene.notices("m1:t11")).toHaveLength(1); });
  scene.setFacts("m1:t11", { status: { state: "done" } });

  const spawned = spawn(server, GROUP_ID, workerBody({ machine: "m1", name: "wk-starting", ticket: TICKET, prompt: PROMPT }));
  await vi.waitFor(() => { expect(delivering).not.toBe(""); });
  scene.setFacts(delivering, { status: { state: "idle" } });

  okJson(await report(server, GROUP_ID, LEAD, 1, { kind: "done", summary: "done", links: ["https://example.com/pull/701"], evidence: "merged", issueNumber: TICKET }), "lead done");

  const live = await scene.live();
  expect(live).not.toContain("t11");
  expect(live).toContain(delivering);
  release();
  spawnOk(await spawned, "spawn");
});
