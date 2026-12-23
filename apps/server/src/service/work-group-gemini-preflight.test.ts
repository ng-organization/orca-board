// Gemini App 可选能力的 macOS 四项硬检：系统、App 装了且登录、新开终端里的辅助功能授权、没锁屏。
// 检查只读，绝不安装、绝不改系统设置；探测本身失败要如实报，不当成「没装」。询问与安装见 .consent 那份。
import { describe, expect, it } from "vitest";
import { checkOf, FakeMacFleet, HOME, type FleetOptions, type MacFacts } from "./work-group-gemini-preflight-test-fixture.ts";
import type { GeminiAppPreflightResult } from "./work-group-gemini-preflight.ts";

function expectFailWithGuidance(result: GeminiAppPreflightResult, id: string): string {
  const check = checkOf(result, id);
  expect(result.ok, `${id} 不过时整体不得通过`).toBe(false);
  expect(check.status, `${id} 应为 fail：${JSON.stringify(result)}`).toBe("fail");
  expect(check.guidanceSteps?.length, `${id} 要给至少 2 步人工引导`).toBeGreaterThanOrEqual(2);
  return [check.message, ...(check.guidanceSteps ?? [])].join("\n");
}

const checkMac = (facts: Partial<MacFacts>, options: FleetOptions = {}): Promise<GeminiAppPreflightResult> =>
  new FakeMacFleet({ "mac-a": facts }, options).checker.check({ machine: "mac-a" });

describe("四项硬检", () => {
  it.each([
    { machine: "mac-a", on: "mac-a", terminal: "mac-a/t101" },
    { machine: "m1", on: undefined, terminal: "t101" },
  ])("$machine 四项全过：辅助功能在该设备新开终端里核验，用完就清掉那个终端，全程无副作用", async ({ machine, on, terminal }) => {
    const fleet = new FakeMacFleet({ [machine]: {} });
    const result = await fleet.checker.check({ machine });
    expect(result).toMatchObject({ ok: true, machine, needsInstallConsent: false, missingDependencies: [] });
    expect(result.checks.map((c) => [c.id, c.status])).toEqual([
      ["macos", "pass"], ["gemini_app", "pass"], ["accessibility", "pass"], ["screen_unlocked", "pass"],
    ]);
    expect(fleet.runs.map((run) => [run.on, run.argv])).toEqual([[on, ["agent-desktop", "status"]]]);
    expect([fleet.killed, fleet.removed]).toEqual([[terminal], [terminal]]);
    expect(fleet.sideEffects).toEqual([]);
  });

  it("非 macOS（Linux）→ 不通过，macos 项写明实际系统", async () => {
    const fleet = new FakeMacFleet({ "linux-a": { os: "Linux" } });
    const result = await fleet.checker.check({ machine: "linux-a" });
    expect(result.ok).toBe(false);
    expect(checkOf(result, "macos").status).toBe("fail");
    expect(checkOf(result, "macos").message).toContain("Linux");
    expect(fleet.sideEffects).toEqual([]);
  });

  it.each([
    { label: "没装 Gemini App", patch: { geminiInstalled: false }, pattern: /Gemini/u },
    { label: "Gemini App 没登录", patch: { geminiLoggedIn: false }, pattern: /not signed in/u },
  ])("$label → gemini_app 不通过，只给分步人工引导，不动手", async ({ patch, pattern }) => {
    const fleet = new FakeMacFleet({ "mac-a": patch });
    const result = await fleet.checker.check({ machine: "mac-a" });
    expect(expectFailWithGuidance(result, "gemini_app")).toMatch(pattern);
    expect(fleet.sideEffects).toEqual([]);
  });

  it("旧父进程有辅助功能授权、但新开终端里 Herdr Core.app 没授权 → 不通过，引导点名 Herdr Core.app 并区分 Herdr.app", async () => {
    const fleet = new FakeMacFleet({ "mac-a": { herdrCoreAx: false } });
    const result = await fleet.checker.check({ machine: "mac-a" });
    expectFailWithGuidance(result, "accessibility");
    const steps = checkOf(result, "accessibility").guidanceSteps ?? [];
    expect(steps.join("\n")).toContain("Herdr Core.app");
    for (const step of steps.filter((s) => s.includes("Herdr.app"))) {
      expect(step, "提到 Herdr.app 的那一步必须同时点名 Herdr Core.app").toContain("Herdr Core.app");
    }
    expect(fleet.runs.map((run) => run.on)).toEqual(["mac-a"]);
    expect(fleet.sideEffects, "绝不绕过系统授权").toEqual([]);
  });

  it("当前锁屏 → screen_unlocked 不通过，写明锁屏原因", async () => {
    expect(expectFailWithGuidance(await checkMac({ locked: true }), "screen_unlocked")).toMatch(/lock/iu);
  });

  it("agent-desktop 不在 PATH 上、但装在 ~/.local/bin 里：算装了", async () => {
    const probes: string[] = [];
    const result = await checkMac({}, {
      exec: (argv) => {
        probes.push(argv.join(" "));
        return argv[0] === "which" ? { code: 1 } : undefined;
      },
    });
    expect(result).toMatchObject({ ok: true, missingDependencies: [] });
    expect(probes).toContain(`test -x ${HOME}/.local/bin/agent-desktop`);
  });
});

describe("探测本身出错时如实报", () => {
  it("系统探测超时：不抛错，macos 项写明超时", async () => {
    const result = await checkMac({}, { exec: () => ({ code: null, timedOut: true }) });
    expect(result.ok).toBe(false);
    expect(checkOf(result, "macos").message).toContain("timed out");
  });

  it("查 Gemini.app 超时：报超时，不说成没装", async () => {
    const result = await checkMac({}, {
      exec: (argv) => (argv[2] === "/Applications/Gemini.app" ? { code: null, timedOut: true } : undefined),
    });
    expect(checkOf(result, "gemini_app").status).toBe("fail");
    expect(checkOf(result, "gemini_app").message).toContain("timed out");
    expect(checkOf(result, "gemini_app").message).not.toContain("not installed");
  });

  it("查登录态抛错：gemini_app 不通过，带上原因码", async () => {
    const result = await checkMac({}, { deps: { isGeminiLoggedIn: () => Promise.reject(new Error("window bridge unreachable")) } });
    expect(checkOf(result, "gemini_app").status).toBe("fail");
    expect(checkOf(result, "gemini_app").message).toContain("sign-in state on \"mac-a\": call_failed");
  });

  it("新开终端里没有 agent-desktop（退出码 127）：辅助功能不通过，写明退出码", async () => {
    const check = checkOf(await checkMac({ agentDesktop: false }), "accessibility");
    expect(check.status).toBe("fail");
    expect(check.message).toContain("exit code 127");
  });

  it.each([["granted", "pass"], ["denied", "fail"]])("agent-desktop 把授权直接放在 data 下（%s）也认得", async (state, status) => {
    const screen = JSON.stringify({ ok: true, command: "permissions", data: { accessibility: { state } } });
    expect(checkOf(await checkMac({}, { screen }), "accessibility").status).toBe(status);
  });

  it.each([
    { label: "屏幕上不是 JSON", options: { screen: "not json at all" }, reason: "no JSON object" },
    { label: "等终端超时", options: { wait: { ended: false, reason: "timeout", exit_code: null } }, reason: "timed out" },
  ] satisfies readonly { label: string; options: FleetOptions; reason: string }[])(
    "新开终端的辅助功能核验：$label → 不通过并写明原因", async ({ options, reason }) => {
    const check = checkOf(await checkMac({}, options), "accessibility");
    expect(check.status).toBe("fail");
    expect(check.message).toContain(reason);
  });

  it("探测终端清不掉：检查照样通过，但把清理失败写进说明", async () => {
    const denied = await checkMac({}, { cleanupDenied: true });
    expect(denied.ok).toBe(true);
    expect(checkOf(denied, "accessibility").message).toContain("kill: call_failed");
    expect(checkOf(denied, "accessibility").message).toContain("remove: call_failed");

    const { runTerminal } = new FakeMacFleet({ "mac-a": {} }).deps.dispatch;
    const noRemove = await checkMac({}, { deps: { dispatch: { runTerminal } } });
    expect(checkOf(noRemove, "accessibility").message).toContain("no removeTerminal");
  });
});
