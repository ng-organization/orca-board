// 验收测试：#862（#746 M5 / #783 第 ④ 块）第 1、2 条——Gemini App 可选能力的 macOS 四项硬检，
// 以及缺失操控依赖「只问一次、同意后只往家目录装、App 本体 / 登录 / 辅助功能永远只给分步引导」。
// 纯内存：假设备见 work-groups-862-test-fixture.ts（命令词表、副作用记录都在那里写明）。设备名、路径都是假的。
//
// 待实现（apps/server/src/service/work-group-gemini-preflight.ts）的公开契约：
//
//   createGeminiAppPreflightChecker(deps: {
//     client: Pick<HerdrClientPort, "execOnMachine" | "waitTerminal" | "readTerminalScreen">;
//     dispatch: Pick<HerdrDispatchPort, "runTerminal"> & Partial<HerdrDispatchPort>;  // 新开终端、（同意后）写文件
//     isGeminiLoggedIn(input: { machine: string }): Promise<boolean>;  // 真实现经驱动 / agent-desktop 读 Gemini 窗口登录态
//     // 可以再加可选依赖（如持久化「问过没有」的存储）；不传时退回进程内记忆，本测试只用同一个 checker。
//   }): {
//     check(input: { machine: string }): Promise<GeminiAppPreflightResult>;  // 只读：绝不安装、绝不改系统设置、绝不打开 App
//     answerInstallConsent(input: { machine: string; consent: boolean }): Promise<unknown>;  // 交办人对缺失依赖的回答
//   };
//   // machine：m1 = 主控机本机（execOnMachine 用 onLocalCore: true，runTerminal 不带 on）；其余 = herdr-core 设备名。
//
//   interface GeminiAppPreflightResult {
//     ok: boolean;     // 下面 4 项全是 "pass" 且 missingDependencies 为空时才为 true
//     machine: string;
//     checks: readonly {
//       id: "macos" | "gemini_app" | "accessibility" | "screen_unlocked";
//       status: "pass" | "fail" | "not_applicable";  // 非 macOS 时后 3 项可省略或标 not_applicable / fail
//       message: string;                     // 不通过时写明原因
//       guidanceSteps?: readonly string[];   // 需要人动手时的分步人工引导（至少 2 步）
//     }[];
//     missingDependencies: readonly ("gemini-task-worker" | "agent-desktop")[];  // 只收这两样操控依赖
//     needsInstallConsent: boolean;  // 缺依赖且该设备还没问过交办人才为 true；交办人回答过后同设备再查一律 false
//     message?: string;
//   }
//
// 四项检查（任一项不过 ok 即为 false，没有跳过开关）：
//   macos           `uname -s` 为 Darwin；否则 fail，message 写出实际系统名（如 Linux）
//   gemini_app      Gemini.app 存在（test -d …/Gemini.app 之类）且 isGeminiLoggedIn 为 true；未装、未登录都 fail 并给分步引导
//   accessibility   在目标设备**新开终端**（dispatch.runTerminal，远端带 on: <设备名>）里跑 agent-desktop status / permissions，
//                   用该终端的 waitTerminal 退出码 + readTerminalScreen 输出判定；不得拿 machine.exec 继承来的授权当结论。
//                   fail 时引导点名 `Herdr Core.app`；提到 `Herdr.app` 的那一步必须同时点名 `Herdr Core.app` 以示区分
//   screen_unlocked `ioreg -n Root -d1 [-a]` 里有 CGSSessionScreenIsLocked = Yes / <true/> 即锁屏，fail
import { describe, expect, it } from "vitest";
import {
  HOME, exportedFn, fakeFleet, field, list, loadOptionalModule, strings, type FakeFleet, type MacFacts, type SideEffect,
} from "./work-groups-862-test-fixture.ts";

// ───────── 按约定对齐：只改这一节 ─────────
const PREFLIGHT = "service/work-group-gemini-preflight.ts";
const CREATE = "createGeminiAppPreflightChecker";
// ─────────────────────────────────────────

const CHECK_IDS: readonly string[] = ["macos", "gemini_app", "accessibility", "screen_unlocked"];
const SYSTEM_DIR = /(?:^|[\s'"=:])\/(?:Applications|System|Library|usr|bin|sbin|etc|opt|private|var)(?:\/|[\s'"]|$)/u;
const FORBIDDEN = /\bsudo\b|tccutil|TCC\.db|osascript|\bbrew\b|\bmas\b|\binstaller\b|hdiutil|spctl|csrutil|Gemini\.app|x-apple\.systempreferences/u;
const HOME_REF = new RegExp(`${HOME}(?:/|[\\s'"]|$)|(?:^|[\\s'"=])~/|\\$HOME`, "u");

interface Harness {
  readonly fleet: FakeFleet;
  readonly check: (machine: string) => Promise<unknown>;
  readonly answer: (machine: string, consent: boolean) => Promise<unknown>;
}

async function makeChecker(devices: Readonly<Record<string, Partial<MacFacts>>>): Promise<Harness> {
  const fleet = fakeFleet(devices);
  const create = exportedFn(await loadOptionalModule(PREFLIGHT), CREATE);
  const checker = await create({ client: fleet.client, dispatch: fleet.dispatch, isGeminiLoggedIn: fleet.isGeminiLoggedIn });
  const method = (name: string) => async (input: unknown): Promise<unknown> => {
    const fn = field(checker, name);
    if (typeof fn !== "function") throw new Error(`${CREATE}() result has no ${name}() method`);
    const out: unknown = await Promise.resolve(Reflect.apply(fn, checker, [input]));
    return out;
  };
  return {
    fleet,
    check: (machine) => method("check")({ machine }),
    answer: (machine, consent) => method("answerInstallConsent")({ machine, consent }),
  };
}

function checkOf(result: unknown, id: string): unknown {
  return list(field(result, "checks")).find((c) => field(c, "id") === id);
}

const guidance = (check: unknown): readonly string[] => strings(field(check, "guidanceSteps"));
const explain = (check: unknown): string => [field(check, "message"), ...guidance(check)].filter((s) => typeof s === "string").join("\n");
const missing = (result: unknown): readonly string[] => [...strings(field(result, "missingDependencies"))].sort();

function expectFailWithGuidance(result: unknown, id: string): readonly string[] {
  const check = checkOf(result, id);
  expect(field(result, "ok"), `${id} 不过时整体不得通过`).toBe(false);
  expect(field(check, "status"), `${id} 应为 fail：${JSON.stringify(result)}`).toBe("fail");
  expect(guidance(check).length, `${id} 要给至少 2 步人工引导`).toBeGreaterThanOrEqual(2);
  return guidance(check);
}

function installViolations(effects: readonly SideEffect[]): readonly string[] {
  return effects.flatMap((e) => {
    const args = e.via === "writeFile" ? e.text : e.text.slice((e.argv[0] ?? "").length);
    const hits = [SYSTEM_DIR.test(args) ? "system dir" : null, FORBIDDEN.test(e.text) ? "forbidden tool/target" : null];
    return hits.filter((h): h is string => h !== null).map((h) => `${h}: ${e.via} ${e.text}`);
  });
}

describe("#862 第 1 条 macOS 四项硬检", () => {
  it.each(["mac-a", "m1"])("#862 第 1 条 %s 四项全过 → ok: true、4 项均 pass，辅助功能在该设备新开终端里核验，全程无副作用", async (machine) => {
    const h = await makeChecker({ [machine]: {} });
    const result = await h.check(machine);
    expect(result).toMatchObject({ ok: true, machine, needsInstallConsent: false });
    expect(missing(result)).toEqual([]);
    for (const id of CHECK_IDS) expect(field(checkOf(result, id), "status"), `${id}：${JSON.stringify(result)}`).toBe("pass");
    const fresh = h.fleet.runs.filter((r) => (r.on ?? "m1") === machine && r.argv.join(" ").includes("agent-desktop"));
    expect(fresh.length, "辅助功能必须在目标设备新开终端里跑 agent-desktop 核验").toBeGreaterThanOrEqual(1);
    expect(h.fleet.sideEffects).toEqual([]);
  });

  it("#862 第 1 条 非 macOS（Linux）→ 不通过，macos 项写明实际系统", async () => {
    const h = await makeChecker({ "linux-a": { os: "Linux" } });
    const result = await h.check("linux-a");
    expect(field(result, "ok")).toBe(false);
    const check = checkOf(result, "macos");
    expect(field(check, "status")).toBe("fail");
    expect(explain(check)).toContain("Linux");
    expect(h.fleet.sideEffects).toEqual([]);
  });

  it.each([
    { label: "Gemini App 未安装", patch: { geminiInstalled: false }, pattern: /Gemini/u },
    { label: "Gemini App 未登录", patch: { geminiLoggedIn: false }, pattern: /登录|log\s*in|sign\s*in/iu },
  ])("#862 第 1 条 $label → gemini_app 不通过，附分步人工引导", async ({ patch, pattern }) => {
    const h = await makeChecker({ "mac-a": patch });
    const result = await h.check("mac-a");
    expectFailWithGuidance(result, "gemini_app");
    expect(explain(checkOf(result, "gemini_app"))).toMatch(pattern);
    expect(h.fleet.sideEffects, "只给引导，不动手安装或登录").toEqual([]);
  });

  it("#862 第 1 条 旧父进程有辅助功能授权、但新开终端里 Herdr Core.app 没授权 → 不通过（不吃假阳性），引导点名 Herdr Core.app 并区分 Herdr.app", async () => {
    const h = await makeChecker({ "mac-a": { herdrCoreAx: false, parentAx: true } });
    const result = await h.check("mac-a");
    const steps = expectFailWithGuidance(result, "accessibility");
    expect(steps.join("\n")).toContain("Herdr Core.app");
    for (const step of steps.filter((s) => s.includes("Herdr.app"))) {
      expect(step, "提到 Herdr.app 的那一步必须同时点名 Herdr Core.app").toContain("Herdr Core.app");
    }
    expect(h.fleet.runs.some((r) => r.on === "mac-a" && r.argv.join(" ").includes("agent-desktop"))).toBe(true);
    expect(h.fleet.sideEffects, "绝不绕过系统授权").toEqual([]);
  });

  it("#862 第 1 条 当前锁屏 → screen_unlocked 不通过，写明锁屏原因", async () => {
    const h = await makeChecker({ "mac-a": { locked: true } });
    const result = await h.check("mac-a");
    expect(field(result, "ok")).toBe(false);
    const check = checkOf(result, "screen_unlocked");
    expect(field(check, "status")).toBe("fail");
    expect(explain(check)).toMatch(/锁屏|lock/iu);
  });
});

describe("#862 第 2 条 缺失操控依赖只问一次，且不绕过系统授权", () => {
  it.each([
    { label: "缺 gemini-task-worker", patch: { skill: false }, expected: ["gemini-task-worker"] },
    { label: "缺 agent-desktop", patch: { agentDesktop: false }, expected: ["agent-desktop"] },
    { label: "两样都缺", patch: { skill: false, agentDesktop: false }, expected: ["agent-desktop", "gemini-task-worker"] },
  ])("#862 第 2 条 $label → 首次检查 needsInstallConsent: true 并列出缺项，检查本身不安装", async ({ patch, expected }) => {
    const h = await makeChecker({ "mac-a": patch });
    const result = await h.check("mac-a");
    expect(field(result, "needsInstallConsent")).toBe(true);
    expect(missing(result)).toEqual(expected);
    expect(field(result, "ok"), "缺操控依赖时不算具备 gemini_app 能力").not.toBe(true);
    expect(h.fleet.sideEffects, "没问过交办人之前绝不动手").toEqual([]);
  });

  it("#862 第 2 条 交办人拒绝后同设备再查不再询问、也不安装；别的设备照常首次询问", async () => {
    const h = await makeChecker({ "mac-a": { skill: false }, "mac-b": { skill: false } });
    expect(field(await h.check("mac-a"), "needsInstallConsent")).toBe(true);
    await h.answer("mac-a", false);
    for (let round = 0; round < 2; round += 1) {
      const again = await h.check("mac-a");
      expect(field(again, "needsInstallConsent"), "拒绝过就不再追问").toBe(false);
      expect(missing(again)).toEqual(["gemini-task-worker"]);
      expect(field(again, "ok")).not.toBe(true);
    }
    expect(h.fleet.sideEffects, "拒绝后不得安装").toEqual([]);
    expect(field(await h.check("mac-b"), "needsInstallConsent"), "询问记录按设备分开").toBe(true);
  });

  it("#862 第 2 条 交办人明确同意后只往家目录装：无 sudo、无系统目录、不碰 Gemini App 与系统授权；装完同设备不再询问", async () => {
    const h = await makeChecker({ "mac-a": { skill: false, agentDesktop: false, geminiInstalled: false, herdrCoreAx: false } });
    expect(field(await h.check("mac-a"), "needsInstallConsent")).toBe(true);
    expect(h.fleet.sideEffects).toEqual([]);
    await h.answer("mac-a", true);
    const effects = h.fleet.sideEffects;
    expect(effects.length, "同意后要真的执行安装").toBeGreaterThan(0);
    expect(installViolations(effects)).toEqual([]);
    expect(effects.some((e) => HOME_REF.test(e.text)), `安装目标须在家目录：${JSON.stringify(effects)}`).toBe(true);
    const after = await h.check("mac-a");
    expect(field(after, "needsInstallConsent")).toBe(false);
    expectFailWithGuidance(after, "gemini_app");
    expectFailWithGuidance(after, "accessibility");
  });

  it.each([
    { label: "Gemini App 未安装 + 辅助功能缺失", patch: { geminiInstalled: false, herdrCoreAx: false }, failing: ["gemini_app", "accessibility"] },
    { label: "Gemini App 未登录", patch: { geminiLoggedIn: false }, failing: ["gemini_app"] },
  ])("#862 第 2 条 $label：只给分步人工引导，不算待装依赖、不发起询问；即便同意安装也绝不自动装 App 或绕过授权", async ({ patch, failing }) => {
    const h = await makeChecker({ "mac-a": patch });
    const result = await h.check("mac-a");
    for (const id of failing) expectFailWithGuidance(result, id);
    expect(missing(result), "App 本体 / 登录 / 辅助功能不是可代装的依赖").toEqual([]);
    expect(field(result, "needsInstallConsent")).toBe(false);
    expect(h.fleet.sideEffects).toEqual([]);
    await h.answer("mac-a", true);
    expect(installViolations(h.fleet.sideEffects)).toEqual([]);
    for (const id of failing) expectFailWithGuidance(await h.check("mac-a"), id);
  });
});
