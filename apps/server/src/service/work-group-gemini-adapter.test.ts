// Gemini App 挑设备：没有合格 macOS 设备时报卡住，绝不悄悄降级为命令行版。
// 跑活时写到终端的状态见 work-group-gemini-runner.integration 那份，名额见 .slots 那份。
import { describe, expect, it } from "vitest";
import { selectGeminiAppDevice } from "./work-group-gemini-adapter.ts";
import { FakeMacFleet, type MacFacts } from "./work-group-gemini-preflight-test-fixture.ts";

describe("挑设备：只要四项全过的 macOS，没有就报卡住，绝不退回命令行版", () => {
  it("跳过 Linux 和锁屏的，选中四项全过的那台", async () => {
    const { checker } = new FakeMacFleet({ "linux-a": { os: "Linux" }, "mac-locked": { locked: true }, "mac-ok": {} });
    expect(await selectGeminiAppDevice({ checker }, { candidates: ["linux-a", "mac-locked", "mac-ok"] })).toEqual({
      ok: true, machine: "mac-ok", mode: "gemini_app",
    });
  });

  it.each([
    { label: "只有 Linux", devices: { "linux-a": { os: "Linux" }, "linux-b": { os: "Linux" } }, reasons: [/Linux/u, /Linux/u] },
    {
      label: "锁屏、缺 Herdr Core.app 授权、没登录的 macOS 加一台 Linux",
      devices: { "mac-locked": { locked: true }, "mac-noax": { herdrCoreAx: false }, "mac-out": { geminiLoggedIn: false }, "linux-a": { os: "Linux" } },
      reasons: [/lock/iu, /Herdr Core\.app/u, /not signed in/u, /Linux/u],
    },
    { label: "一台候选都没有", devices: {}, reasons: [] },
  ] satisfies readonly { label: string; devices: Readonly<Record<string, Partial<MacFacts>>>; reasons: readonly RegExp[] }[])(
    "$label → 报卡住，逐台写明原因", async ({ devices, reasons }) => {
    const candidates = Object.keys(devices);
    const { checker } = new FakeMacFleet(devices);
    const result = await selectGeminiAppDevice({ checker }, { candidates });
    if (result.ok) throw new Error(`unexpectedly selected ${result.machine}`);
    expect(result.kind).toBe("stuck");
    expect(result).not.toHaveProperty("mode");
    expect(result.devices.map((d) => d.machine), "每台候选设备都要列出失败原因").toEqual(candidates);
    for (const [i, reason] of reasons.entries()) expect(result.devices[i]?.message).toMatch(reason);
  });
});
