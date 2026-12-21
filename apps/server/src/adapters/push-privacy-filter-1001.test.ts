// #1001 验收测试（标准 4）：推送发往外部推送服务前，项目名与 AI 名先过本机私人词检查。
//
// 被测模块 apps/server/src/adapters/push-privacy-filter.ts 在工人动手前还不存在，按拼接出来的路径在运行时加载。
// 约定的导出与入参（照此实现，测试一字不改应全绿）：
//   createPushPrivacyFilter(options) → { filter(input) }（也认 filterLabels / sanitize / apply 这几个方法名，或直接返回函数）
//     options = {
//       scanLines?: 与 @orca-board/leak-scan 的 scanLines 同签名的注入扫描器：入参 { lines: [{ location, text }], env, gitleaksBin, ... }，
//                   返回 Promise<LeakScanResult>；命中时 findings[].location 原样带回命中那一行的 location。
//                   测试注入一个只认一个私人词的假扫描器，同一对象里也以 scanner 名字传一份。
//       env?: Record<string, string | undefined>; homeDir?: string; privateConfigPath?: string;
//                   测试准备了一份只含这条私人词规则的临时 gitleaks 配置，三处都指向它（实现若先探测私人词文件在不在，会看到它）。
//       logger?: ServerLogger;
//     }
//   filter({ projectName, aiName, locale: "zh-CN" | "en" }) → { projectName: string; aiName: string; ... }，可为 Promise。
//     项目名命中 → zh-CN「一个项目」、en「a project」；AI 名命中 → 不含私人词的中性称呼；不命中原样返回。
//     返回的整个对象（含任何附加字段）都不得带私人词原文。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolvePrivateGitleaksConfigFile } from "@orca-board/host-runtime";
import type { LeakFinding, LeakScanResult } from "@orca-board/leak-scan";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createNoopLogger } from "./logger.ts";

const FILTER_MODULE = ["./", "push-privacy-filter", ".ts"].join("");
const PRIVATE_WORD = "halcyonmoth";

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 临时主目录里放一份只含一条私人词规则的 gitleaks 配置，返回指向它的 env / homeDir / privateConfigPath。 */
function privateRuleHome(): { env: Record<string, string | undefined>; homeDir: string; privateConfigPath: string } {
  const homeDir = mkdtempSync(join(tmpdir(), "orca-push-filter-1001-"));
  homes.push(homeDir);
  const baseEnv = { HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, ".config"), PATH: process.env["PATH"] };
  const privateConfigPath = resolvePrivateGitleaksConfigFile({ env: baseEnv, homeDir });
  mkdirSync(dirname(privateConfigPath), { recursive: true });
  const rule = ["[[rules]]", 'id = "orca-1001-private-word"', 'description = "1001 test private word"', `regex = '''(?i)${PRIVATE_WORD}'''`, ""];
  writeFileSync(privateConfigPath, rule.join("\n"), { mode: 0o600 });
  return { env: { ...baseEnv, ORCA_BOARD_PRIVATE_GITLEAKS: privateConfigPath }, homeDir, privateConfigPath };
}

const ScanInputShape = z.object({ lines: z.array(z.object({ location: z.string(), text: z.string() })) });

/** 假扫描器：哪一行含私人词（不分大小写）就报一条 private_word，location 原样带回。 */
function fakeScanLines(params: unknown): Promise<LeakScanResult> {
  const findings: LeakFinding[] = ScanInputShape.parse(params)
    .lines.filter((line) => line.text.toLowerCase().includes(PRIVATE_WORD))
    .map((line) => ({ category: "private_word", ruleId: "orca-1001-private-word", location: line.location, isPathMatch: false }));
  const result: LeakScanResult = findings.length > 0 ? { kind: "leaks", findings } : { kind: "clean" };
  return Promise.resolve(result);
}

type FilterFn = (input: unknown) => unknown;

function filterMethod(filter: unknown): FilterFn {
  if (typeof filter === "function") {
    return (input) => {
      const out: unknown = Reflect.apply(filter, undefined, [input]);
      return out;
    };
  }
  for (const name of ["filter", "filterLabels", "sanitize", "apply"]) {
    const fn: unknown = typeof filter === "object" && filter !== null ? Reflect.get(filter, name) : undefined;
    if (typeof fn === "function") {
      return (input) => {
        const out: unknown = Reflect.apply(fn, filter, [input]);
        return out;
      };
    }
  }
  throw new Error("createPushPrivacyFilter 的结果上找不到 filter / filterLabels / sanitize / apply");
}

const LabelsShape = z.object({ projectName: z.string(), aiName: z.string() });

interface Filtered {
  readonly projectName: string;
  readonly aiName: string;
  readonly serialized: string;
}

async function runFilter(input: { projectName: string; aiName: string; locale: "zh-CN" | "en" }): Promise<Filtered> {
  const mod: unknown = await import(/* @vite-ignore */ FILTER_MODULE);
  const create: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, "createPushPrivacyFilter") : undefined;
  if (typeof create !== "function") throw new Error("push-privacy-filter.ts 没有导出 createPushPrivacyFilter");
  const options = { ...privateRuleHome(), scanLines: fakeScanLines, scanner: fakeScanLines, logger: createNoopLogger() };
  const filter: unknown = await Reflect.apply(create, undefined, [options]);
  const raw: unknown = await filterMethod(filter)(input);
  return { ...LabelsShape.parse(raw), serialized: JSON.stringify(raw).toLowerCase() };
}

it.each([
  ["zh-CN", "一个项目"],
  ["en", "a project"],
] as const)("标准4：项目名命中私人词时换成中性名称（%s →「%s」），AI 名不命中保持原样，结果里没有私人词原文", async (locale, neutral) => {
  const result = await runFilter({ projectName: "Halcyonmoth-api", aiName: "Claude", locale });
  expect(result.projectName).toBe(neutral);
  expect(result.aiName).toBe("Claude");
  expect(result.serialized).not.toContain(PRIVATE_WORD);
});

it("标准4：AI 名命中私人词时换成不含私人词的中性称呼，项目名不命中保持原样", async () => {
  const result = await runFilter({ projectName: "orca-board", aiName: "halcyonmoth-reviewer", locale: "zh-CN" });
  expect(result.projectName).toBe("orca-board");
  expect(result.aiName.trim()).not.toBe("");
  expect(result.aiName.toLowerCase()).not.toContain(PRIVATE_WORD);
  expect(result.serialized).not.toContain(PRIVATE_WORD);
});

it("标准4：项目名与 AI 名都不命中时原样返回", async () => {
  const result = await runFilter({ projectName: "orca-board", aiName: "agy", locale: "en" });
  expect({ projectName: result.projectName, aiName: result.aiName }).toEqual({ projectName: "orca-board", aiName: "agy" });
});

it("标准4：项目名与 AI 名同时命中（大小写不同）时都被替换，返回的整个对象里都没有私人词原文", async () => {
  const result = await runFilter({ projectName: "HALCYONMOTH", aiName: "Claude (HalcyonMoth)", locale: "en" });
  expect(result.projectName).toBe("a project");
  expect(result.aiName.trim()).not.toBe("");
  expect(result.serialized).not.toContain(PRIVATE_WORD);
});
