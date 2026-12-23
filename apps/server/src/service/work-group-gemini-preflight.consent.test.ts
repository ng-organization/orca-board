// 缺操控依赖（gemini-task-worker、agent-desktop）时：每台设备只问交办人一次，没点头或拒绝就绝不安装，
// 同意后只往家目录装；App 本体、登录、辅助功能授权永远只给人工引导，不代装、不绕过。
import { describe, expect, it } from "vitest";
import { checkOf, FakeMacFleet, HOME } from "./work-group-gemini-preflight-test-fixture.ts";
import { createGeminiAppPreflightChecker, type GeminiAppConsentStore } from "./work-group-gemini-preflight.ts";

const MAC = { machine: "mac-a" };
const SKILL_SOURCE = "https://example.invalid/skills/gemini-task-worker.git";
const NOTHING_INSTALLED = { skill: false, agentDesktop: false };
const isSkillFile = (argv: readonly string[], file = ""): boolean => (argv[2] ?? "").includes(`gemini-task-worker/${file}`);

describe("只问一次，没点头绝不安装", () => {
  it.each([
    { label: "缺 gemini-task-worker", patch: { skill: false }, missing: ["gemini-task-worker"] },
    { label: "缺 agent-desktop", patch: { agentDesktop: false }, missing: ["agent-desktop"] },
    { label: "两样都缺", patch: NOTHING_INSTALLED, missing: ["gemini-task-worker", "agent-desktop"] },
  ])("$label → 首次检查请求确认并列出缺项，检查本身不安装", async ({ patch, missing }) => {
    const fleet = new FakeMacFleet({ "mac-a": patch }, { deps: { skillSource: SKILL_SOURCE } });
    expect(await fleet.checker.check(MAC)).toMatchObject({ ok: false, needsInstallConsent: true, missingDependencies: missing });
    expect(fleet.sideEffects, "没问过交办人之前绝不动手").toEqual([]);
  });

  it("第一次询问还没回时不重复问，写明在等答复；别的设备照常首次询问", async () => {
    const { checker } = new FakeMacFleet({ "mac-a": { skill: false }, "mac-b": { skill: false } });
    expect((await checker.check(MAC)).needsInstallConsent).toBe(true);
    const pending = await checker.check(MAC);
    expect(pending.needsInstallConsent).toBe(false);
    expect(pending.message).toContain("pending reply");
    expect((await checker.check({ machine: "mac-b" })).needsInstallConsent).toBe(true);
  });

  it("交办人拒绝后：两样依赖一样都不装，同设备再查也不再询问；别的设备照常首次询问", async () => {
    const fleet = new FakeMacFleet({ "mac-a": NOTHING_INSTALLED, "mac-b": NOTHING_INSTALLED }, { deps: { skillSource: SKILL_SOURCE } });
    expect((await fleet.checker.check(MAC)).needsInstallConsent).toBe(true);
    expect(await fleet.checker.answerInstallConsent({ ...MAC, consent: false })).toMatchObject({ consent: false, installed: [], failed: [] });
    expect(fleet.sideEffects, "拒绝后不得安装").toEqual([]);
    for (let round = 0; round < 2; round += 1) {
      expect(await fleet.checker.check(MAC)).toMatchObject({
        ok: false, needsInstallConsent: false, missingDependencies: ["gemini-task-worker", "agent-desktop"],
      });
    }
    expect(fleet.sideEffects, "拒绝后再查也不得安装").toEqual([]);
    expect((await fleet.checker.check({ machine: "mac-b" })).needsInstallConsent, "询问记录按设备分开").toBe(true);
  });

  it("答复记在外部传入的存储里时，换一个检查器也不再问", async () => {
    const answers = new Map<string, boolean>();
    const consentStore: GeminiAppConsentStore = {
      hasAnswered: (machine) => answers.has(machine),
      recordAnswer: (machine, consent) => { answers.set(machine, consent); },
    };
    const { checker, deps } = new FakeMacFleet({ "mac-a": { skill: false } }, { deps: { consentStore } });
    expect((await checker.check(MAC)).needsInstallConsent).toBe(true);
    await checker.answerInstallConsent({ ...MAC, consent: false });
    expect((await createGeminiAppPreflightChecker(deps).check(MAC)).needsInstallConsent).toBe(false);
  });

  it("依赖探测出错（退出码 2）不算缺依赖，也不用掉那一次询问", async () => {
    let probeBroken = true;
    const { checker } = new FakeMacFleet({ "mac-a": { skill: false } }, {
      exec: (argv) => (probeBroken && isSkillFile(argv) ? { code: 2, stderr: "permission error" } : undefined),
    });
    const first = await checker.check(MAC);
    expect(first).toMatchObject({ ok: false, missingDependencies: [], needsInstallConsent: false });
    expect(first.probeErrors?.join(" ")).toContain("permission error");
    probeBroken = false;
    expect(await checker.check(MAC)).toMatchObject({ missingDependencies: ["gemini-task-worker"], needsInstallConsent: true });
  });
});

describe("同意后只往家目录装", () => {
  it("只跑两条装进家目录的命令，不碰 Gemini App 与系统授权；装完同设备不再询问", async () => {
    const fleet = new FakeMacFleet(
      { "mac-a": { ...NOTHING_INSTALLED, geminiInstalled: false, herdrCoreAx: false } }, { deps: { skillSource: SKILL_SOURCE } },
    );
    expect((await fleet.checker.check(MAC)).needsInstallConsent).toBe(true);
    const answer = await fleet.checker.answerInstallConsent({ ...MAC, consent: true });
    expect(answer).toMatchObject({ installed: ["gemini-task-worker", "agent-desktop"], failed: [] });
    expect(fleet.sideEffects).toEqual([
      `mac-a: git clone --depth 1 -- ${SKILL_SOURCE} ${HOME}/.agents/skills/gemini-task-worker`,
      `mac-a: npm install -g --prefix ${HOME}/.local agent-desktop`,
    ]);
    const after = await fleet.checker.check(MAC);
    expect(after).toMatchObject({ needsInstallConsent: false, missingDependencies: [] });
    expect([checkOf(after, "gemini_app").status, checkOf(after, "accessibility").status]).toEqual(["fail", "fail"]);
  });

  it.each([
    { label: "没装 Gemini App、也没辅助功能授权", patch: { geminiInstalled: false, herdrCoreAx: false }, failing: ["gemini_app", "accessibility"] },
    { label: "Gemini App 没登录", patch: { geminiLoggedIn: false }, failing: ["gemini_app"] },
  ])("$label：只给分步人工引导，不算待装依赖、不发起询问；即便同意安装也什么都不动", async ({ patch, failing }) => {
    const fleet = new FakeMacFleet({ "mac-a": patch }, { deps: { skillSource: SKILL_SOURCE } });
    for (const consented of [false, true]) {
      if (consented) await fleet.checker.answerInstallConsent({ ...MAC, consent: true });
      const result = await fleet.checker.check(MAC);
      expect(result).toMatchObject({ ok: false, missingDependencies: [], needsInstallConsent: false });
      expect(result.checks.filter((c) => c.status === "fail").map((c) => c.id)).toEqual(failing);
      for (const id of failing) expect(checkOf(result, id).guidanceSteps?.length, id).toBeGreaterThanOrEqual(2);
      expect(fleet.sideEffects).toEqual([]);
    }
  });

  it("技能目录在但缺 gemini_ctl.py 算没装；没配安装来源时不建空目录充数，写明原因和重试办法", async () => {
    const fleet = new FakeMacFleet({ "mac-a": {} }, {
      exec: (argv) => (isSkillFile(argv, "scripts/gemini_ctl.py") ? { code: 1 } : undefined),
    });
    expect((await fleet.checker.check(MAC)).missingDependencies).toEqual(["gemini-task-worker"]);
    const answer = await fleet.checker.answerInstallConsent({ ...MAC, consent: true });
    expect(answer.installed).toEqual([]);
    expect(answer.failed[0]?.reason).toContain("skillSource");
    expect(answer.retryHint).toBeDefined();
    expect(fleet.sideEffects).toEqual([]);
    const after = await fleet.checker.check(MAC);
    expect(after.needsInstallConsent).toBe(false);
    expect(after.message).toContain("prior consented install failed");
  });
});

describe("装不了时写明真实原因", () => {
  it("git / npm 失败：把两条报错原样带出来", async () => {
    const { checker } = new FakeMacFleet({ "mac-a": NOTHING_INSTALLED }, {
      deps: { skillSource: SKILL_SOURCE },
      exec: (argv) => {
        if (argv[0] === "git") return { code: 128, stderr: "repository not found" };
        return argv[0] === "npm" ? { code: 1, stderr: "EACCES prefix denied" } : undefined;
      },
    });
    const answer = await checker.answerInstallConsent({ ...MAC, consent: true });
    expect(answer.installed).toEqual([]);
    expect(answer.failed).toEqual([
      { dependency: "gemini-task-worker", reason: "git clone failed: repository not found" },
      { dependency: "agent-desktop", reason: "npm install failed: EACCES prefix denied" },
    ]);
    expect(answer.message).toContain("repository not found");
    expect(answer.message).toContain("EACCES prefix denied");
  });

  it.each(["", "relative/home", "~"])("HOME 不是绝对路径（%j）：拒绝安装，不会写出字面的 ~", async (home) => {
    const fleet = new FakeMacFleet({ "mac-a": NOTHING_INSTALLED }, {
      deps: { skillSource: SKILL_SOURCE },
      exec: (argv) => (argv[0] === "printenv" ? { stdout: `${home}\n` } : undefined),
    });
    const answer = await fleet.checker.answerInstallConsent({ ...MAC, consent: true });
    expect(answer.installed).toEqual([]);
    expect(answer.message).toContain("HOME");
    expect(fleet.sideEffects).toEqual([]);
  });

  it("非 macOS：同意了也不装", async () => {
    const fleet = new FakeMacFleet({ "linux-a": { ...NOTHING_INSTALLED, os: "Linux" } }, { deps: { skillSource: SKILL_SOURCE } });
    const answer = await fleet.checker.answerInstallConsent({ machine: "linux-a", consent: true });
    expect(answer.installed).toEqual([]);
    expect(answer.message).toContain("non-macOS");
    expect(fleet.sideEffects).toEqual([]);
  });

  it.each([
    { label: "超时", failure: { code: null, timedOut: true }, reason: "timed out" },
    { label: "断线", failure: new Error("ssh connection reset"), reason: "ssh connection reset" },
  ])("同意后探测系统$label：报真实原因、不说成非 macOS；再查不重复询问，写明上次安装为什么没成", async ({ failure, reason }) => {
    let broken = false;
    const { checker } = new FakeMacFleet({ "mac-a": { skill: false } }, {
      exec: (argv) => (broken && argv[0] === "uname" ? failure : undefined),
    });
    expect((await checker.check(MAC)).needsInstallConsent).toBe(true);
    broken = true;
    const answer = await checker.answerInstallConsent({ ...MAC, consent: true });
    expect(answer.installed).toEqual([]);
    expect(answer.message).toContain(reason);
    expect(answer.message).not.toContain("non-macOS");
    expect(answer.retryHint).toBeDefined();
    broken = false;
    const after = await checker.check(MAC);
    expect(after.needsInstallConsent).toBe(false);
    expect(after.message).toContain("prior consented install failed");
    expect(after.message).toContain(reason);
  });
});
