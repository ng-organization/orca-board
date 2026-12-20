// #887 验收测试（集成：真起子进程，走公开入口 startSafariSession，清理走 session.close() 或 createCleanupCoordinator().runAll()）。
// 只看外面看得到的东西：假 WDA 孙进程 / 假 Appium 的真实 PID 还活不活，假 xcrun 被调了什么、被调时谁还活着。
// 不管工人怎么杀进程（进程组、进程树、按 UDID 找……）都能用同一组用例判。
// 绝不起真实模拟器、不编 WebDriverAgent、不碰在用的看板：假环境见 ios-sim-check.cleanup.integration-helper.ts。
// 标准 3（本机实跑 verify:ios 后 ps 和 simctl list devices booted 不留东西）要真模拟器，留给工人和判单阶段实跑核对。
// 注意：集成测试每条 5 秒（仓库规矩不许改超时），所以忽略 SIGTERM 的孙进程得在约 3 秒内被补一刀 SIGKILL。
// 「DELETE /session 一直不回（超时）」这条没写成自动用例：现在 DELETE 要等 15 秒，超出 5 秒预算；
// 掐断连接（reset）和返回 500 两种失败已覆盖，超时走的是同一个出错分支，判单时实跑或读代码核对。
import { afterEach, describe, expect, it, vi } from "vitest";
import { startSafariSession } from "./appium-safari-session.ts";
import {
  createFakeIosWorld,
  disposeFakeIosWorlds,
  type DeleteMode,
  type FakeAppiumBehavior,
  type FakeIosWorld,
  type GrandchildMode,
  type SimState,
} from "./ios-sim-check.cleanup.integration-helper.ts";
import { createCleanupCoordinator } from "./ios-sim-check.ts";
import { detectIosSimEnvironment } from "./ios-sim-env.ts";

type Trigger = "runAll" | "close";

interface CleanupPath {
  readonly label: string;
  readonly post: "ok" | "fail";
  readonly del: DeleteMode;
  readonly trigger: Trigger;
}

interface Scenario {
  readonly behavior: FakeAppiumBehavior;
  readonly state: SimState;
  readonly trigger: Trigger;
}

const SETTLE = { timeout: 1_500, interval: 50 } as const;

const GRANDCHILD_MODES: readonly { readonly mode: GrandchildMode; readonly label: string }[] = [
  { mode: "ignore-term", label: "孙进程忽略 SIGTERM（与 Appium 同进程组）" },
  { mode: "own-group", label: "孙进程自立进程组（像 detached 起的 xcodebuild，Appium 一退就被收养）" },
];

const STD1_PATHS: readonly CleanupPath[] = [
  { label: "正常跑完后 cleanup.runAll()", post: "ok", del: "ok", trigger: "runAll" },
  { label: "正常跑完后 session.close()（不传 registerCleanup）", post: "ok", del: "ok", trigger: "close" },
  { label: "POST /session 失败（随后 cleanup.runAll()）", post: "fail", del: "ok", trigger: "runAll" },
  { label: "DELETE /session 返回 500", post: "ok", del: "fail", trigger: "runAll" },
  { label: "DELETE /session 连接被掐断", post: "ok", del: "reset", trigger: "runAll" },
];

const STD1_CASES = STD1_PATHS.flatMap((path) =>
  GRANDCHILD_MODES.map((g) => ({ name: `${path.label}，${g.label}`, path, grandchild: g.mode })),
);

/** 模拟器原本没开（本次拉起）：checksWda=false 的那条是 Appium 自己崩了，只要求 Appium 已停、shutdown 照叫。 */
const STD2_BOOTED_BY_US: readonly (CleanupPath & { readonly checksWda: boolean })[] = [
  { label: "正常跑完后 cleanup.runAll()", post: "ok", del: "ok", trigger: "runAll", checksWda: true },
  { label: "正常跑完后 session.close()", post: "ok", del: "ok", trigger: "close", checksWda: true },
  { label: "POST /session 失败", post: "fail", del: "ok", trigger: "runAll", checksWda: true },
  { label: "DELETE /session 返回 500、走 session.close()", post: "ok", del: "fail", trigger: "close", checksWda: true },
  { label: "DELETE /session 时 Appium 崩溃退出、走 session.close()", post: "ok", del: "crash", trigger: "close", checksWda: false },
];

const STD2_ALREADY_BOOTED: readonly CleanupPath[] = [
  { label: "正常跑完后 cleanup.runAll()", post: "ok", del: "ok", trigger: "runAll" },
  { label: "POST /session 失败", post: "fail", del: "ok", trigger: "runAll" },
  { label: "DELETE /session 返回 500、走 session.close()", post: "ok", del: "fail", trigger: "close" },
];

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 照 verify:ios 的样子跑一遍：识别（假）环境 → startSafariSession → 按 trigger 清理。返回 startSafariSession 的报错（没报错为 null）。 */
async function runScenario(world: FakeIosWorld, scenario: Scenario): Promise<string | null> {
  vi.stubEnv("PATH", world.env["PATH"] ?? "");
  const readyEnv = detectIosSimEnvironment(world.env, world.udid, "darwin");
  if (!readyEnv.ok) throw new Error(`假环境没被识别成可用：${readyEnv.reason}`);
  if (readyEnv.simulator.state !== scenario.state) throw new Error(`假模拟器状态不对：${readyEnv.simulator.state}`);
  const cleanup = scenario.trigger === "runAll" ? createCleanupCoordinator() : null;
  const startError = await startSafariSession(readyEnv, "http://127.0.0.1:9/", world.env, cleanup?.register).then(
    async (session) => {
      if (scenario.trigger === "close") await session.close();
      return null;
    },
    (err: unknown) => errorText(err),
  );
  await cleanup?.runAll();
  return startError;
}

function setUp(path: CleanupPath, grandchild: GrandchildMode, state: SimState): { world: FakeIosWorld; scenario: Scenario } {
  const behavior: FakeAppiumBehavior = { grandchild, post: path.post, del: path.del };
  return { world: createFakeIosWorld(behavior, state), scenario: { behavior, state, trigger: path.trigger } };
}

function shutdownSummary(world: FakeIosWorld, checksWda: boolean): Record<string, unknown> {
  const shutdowns = world.xcrunCalls().filter((call) => call.args[0] === "simctl" && call.args[1] === "shutdown");
  return {
    shutdownTargets: [...new Set(shutdowns.map((call) => call.args.slice(2).join(" ")))],
    appiumAliveAtShutdown: shutdowns.some((call) => call.appium !== "gone"),
    ...(checksWda ? { wdaAliveAtShutdown: shutdowns.some((call) => call.wda !== "gone") } : {}),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  disposeFakeIosWorlds();
});

describe("#887 标准 1：清理完成后不留孤儿孙进程（假 Appium 派生的假 xcodebuild WDA）", () => {
  it.each(STD1_CASES)("#887 标准1 $name：清理完成后假 WDA 孙进程和假 Appium 都已退出", async ({ path, grandchild }) => {
    const { world, scenario } = setUp(path, grandchild, "Shutdown");
    const startError = await runScenario(world, scenario);
    expect({ startFailed: startError !== null }, startError ?? "").toEqual({ startFailed: path.post === "fail" });
    await expect.poll(() => world.liveness(), SETTLE).toEqual({ appium: "gone", wda: "gone" });
  });
});

describe("#887 标准 2：本次拉起的模拟器要关、本来开着的不碰（假 xcrun 记账）", () => {
  it.each(STD2_BOOTED_BY_US)(
    "#887 标准2 模拟器原本 Shutdown（本次拉起），$label：停掉 Appium/WDA 之后调用 xcrun simctl shutdown <udid>",
    async (path) => {
      const { world, scenario } = setUp(path, "own-group", "Shutdown");
      await runScenario(world, scenario);
      expect(shutdownSummary(world, path.checksWda), JSON.stringify(world.xcrunCalls())).toEqual({
        shutdownTargets: [world.udid],
        appiumAliveAtShutdown: false,
        ...(path.checksWda ? { wdaAliveAtShutdown: false } : {}),
      });
    },
  );

  it.each(STD2_ALREADY_BOOTED)("#887 标准2 模拟器原本已 Booted，$label：不调用 xcrun simctl shutdown", async (path) => {
    const { world, scenario } = setUp(path, "own-group", "Booted");
    await runScenario(world, scenario);
    const shutdownCalls = world.xcrunCalls().filter((call) => call.args[0] === "simctl" && call.args[1] === "shutdown");
    expect(shutdownCalls).toEqual([]);
  });
});
