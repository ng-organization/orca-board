import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolvePrivateGitleaksConfigFile } from "@orca-board/host-runtime";
import type { LeakFinding } from "@orca-board/leak-scan";
import { expect, it, onTestFinished } from "vitest";
import type { ServerLogger } from "./logger.ts";
import {
  createPushPrivacyFilter,
  type PushLeakScanner,
  type PushPrivacyFilter,
  type PushPrivacyFilterInput,
  type PushPrivacyFilterOptions,
  type PushPrivacyFilterResult,
} from "./push-privacy-filter.ts";

const PRIVATE_WORD = "halcyonmoth";

interface PrivateHome {
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly configPath: string;
}

/** 临时主目录；configPath 是私人词配置该在的位置，文件还没有。 */
function emptyHome(): PrivateHome {
  const homeDir = mkdtempSync(join(tmpdir(), "orca-push-filter-"));
  onTestFinished(() => { rmSync(homeDir, { recursive: true, force: true }); });
  const env = { HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, ".config") };
  return { homeDir, env, configPath: resolvePrivateGitleaksConfigFile({ env, homeDir }) };
}

function homeWithPrivateConfig(): PrivateHome {
  const home = emptyHome();
  mkdirSync(dirname(home.configPath), { recursive: true });
  writeFileSync(home.configPath, `[[rules]]\nid = "private"\nregex = '''(?i)${PRIVATE_WORD}'''\n`, { mode: 0o600 });
  return home;
}

/** 假扫描器：哪一行含这个词（不分大小写）就报一条，location 原样带回。 */
function scannerFor(word: string): PushLeakScanner {
  return ({ lines }) => {
    const findings: LeakFinding[] = lines
      .filter((line) => line.text.toLowerCase().includes(word))
      .map((line) => ({ category: "private_word", ruleId: "private", location: line.location, isPathMatch: false }));
    return Promise.resolve(findings.length > 0 ? { kind: "leaks", findings } : { kind: "clean" });
  };
}

function openFilter({ homeDir, env }: PrivateHome, options: PushPrivacyFilterOptions = {}): PushPrivacyFilter {
  return createPushPrivacyFilter({ homeDir, env, scanLines: scannerFor(PRIVATE_WORD), ...options });
}

const REPLACEMENT_CASES: readonly { readonly label: string; readonly input: PushPrivacyFilterInput; readonly expected: PushPrivacyFilterResult }[] = [
  {
    label: "项目名命中（中文）",
    input: { projectName: "Halcyonmoth-api", aiName: "Claude", locale: "zh-CN" },
    expected: { projectName: "一个项目", aiName: "Claude", projectReplaced: true, aiReplaced: false },
  },
  {
    label: "项目名命中（英文）",
    input: { projectName: "Halcyonmoth-api", aiName: "Claude", locale: "en" },
    expected: { projectName: "a project", aiName: "Claude", projectReplaced: true, aiReplaced: false },
  },
  {
    label: "AI 名命中且认不出程序名",
    input: { projectName: "orca-board", aiName: "halcyonmoth-reviewer", locale: "zh-CN" },
    expected: { projectName: "orca-board", aiName: "一个 AI", projectReplaced: false, aiReplaced: true },
  },
  {
    label: "两个都命中、大小写不同，AI 名只留下干净的程序名",
    input: { projectName: "HALCYONMOTH", aiName: "Claude (HalcyonMoth)", locale: "en" },
    expected: { projectName: "a project", aiName: "Claude", projectReplaced: true, aiReplaced: true },
  },
  {
    label: "都不命中，原样返回",
    input: { projectName: "orca-board", aiName: "agy", locale: "en" },
    expected: { projectName: "orca-board", aiName: "agy", projectReplaced: false, aiReplaced: false },
  },
];

// 整个返回对象逐字段相等：没有附加字段，私人词原文无处可藏。
it.each(REPLACEMENT_CASES)("私人词替换：$label", async ({ input, expected }) => {
  expect(await openFilter(homeWithPrivateConfig()).filter(input)).toEqual(expected);
});

it("不传 scanLines 时默认接真扫描器：只读临时目录里的假私人词配置，命中的换掉并保留干净程序名，没命中的原样放行", async () => {
  const home = homeWithPrivateConfig();
  const warnings: unknown[] = [];
  const filter = createPushPrivacyFilter({
    homeDir: home.homeDir,
    env: { ...home.env, PATH: process.env["PATH"] },
    logger: { warn: (event, fields) => { warnings.push({ event, fields }); } },
  });

  expect(await filter.filter({ projectName: "Halcyonmoth-api", aiName: "Claude (HalcyonMoth)", locale: "zh-CN" })).toEqual({
    projectName: "一个项目", aiName: "Claude", projectReplaced: true, aiReplaced: true,
  });
  expect(await filter.filter({ projectName: "orca-board", aiName: "Codex", locale: "en" })).toEqual({
    projectName: "orca-board", aiName: "Codex", projectReplaced: false, aiReplaced: false,
  });
  expect(warnings).toEqual([]);
});

it("程序名本身就是私人词时不留程序名；同内容只扫一次，换语言也用缓存，配置改过才重扫", async () => {
  const home = homeWithPrivateConfig();
  const scan = scannerFor("claude");
  let scans = 0;
  const filter = openFilter(home, { scanLines: (params) => { scans += 1; return scan(params); } });
  const input = { projectName: "orca-board", aiName: "Claude (team)" };
  const replaced = { projectName: "orca-board", projectReplaced: false, aiReplaced: true };

  expect(await filter.filter({ ...input, locale: "zh-CN" })).toEqual({ ...replaced, aiName: "一个 AI" });
  const scansOnce = scans;
  expect(await filter.filter({ ...input, locale: "en" })).toEqual({ ...replaced, aiName: "an AI" });
  expect(scans).toBe(scansOnce);

  const later = new Date(Date.now() + 10_000);
  utimesSync(home.configPath, later, later);
  await filter.filter(input);
  expect(scans).toBeGreaterThan(scansOnce);
});

const SECRET_INPUT = { projectName: "secret-proj", aiName: "Claude" };
const NEUTRAL_ZH = { projectName: "一个项目", aiName: "一个 AI", projectReplaced: true, aiReplaced: true };
const NEUTRAL_EN = { projectName: "a project", aiName: "an AI", projectReplaced: true, aiReplaced: true };

interface DegradedCase {
  readonly reason: string;
  readonly locale: "zh-CN" | "en";
  readonly expected: PushPrivacyFilterResult;
  readonly open: (logger: Pick<ServerLogger, "warn">) => PushPrivacyFilter;
}

const brokenScanner = (scanLines: PushLeakScanner): DegradedCase["open"] => (logger) => openFilter(homeWithPrivateConfig(), { logger, scanLines });

const DEGRADED_CASES: readonly DegradedCase[] = [
  {
    // 没有配置就是没有私人词要防，原样放行。
    reason: "private_config_missing", locale: "zh-CN", expected: { ...SECRET_INPUT, projectReplaced: false, aiReplaced: false },
    open: (logger) => openFilter(emptyHome(), { logger }),
  },
  {
    // 配置位置上是个目录，读不了。只给配置路径，不给 env 和主目录，走默认值。
    reason: "private_config_unreadable", locale: "zh-CN", expected: NEUTRAL_ZH,
    open: (logger) => createPushPrivacyFilter({ privateConfigPath: emptyHome().homeDir, logger, scanLines: scannerFor(PRIVATE_WORD) }),
  },
  { reason: "missing_binary", locale: "en", expected: NEUTRAL_EN, open: brokenScanner(() => Promise.resolve({ kind: "missing_binary" })) },
  { reason: "scanner_error", locale: "en", expected: NEUTRAL_EN, open: brokenScanner(() => Promise.resolve({ kind: "error", message: "secret-text" })) },
  { reason: "scanner_exception", locale: "en", expected: NEUTRAL_EN, open: brokenScanner(() => Promise.reject(new Error("secret-stack"))) },
];

it.each(DEGRADED_CASES)("扫不成（$reason）：只有没配置时放行原文，其余都换中性称呼；记一条不带原文的警告", async ({ reason, locale, expected, open }) => {
  const warnings: unknown[] = [];
  const filter = open({ warn: (event, fields) => { warnings.push({ event, fields }); } });
  expect(await filter.filter({ ...SECRET_INPUT, locale })).toEqual(expected);
  expect(warnings).toMatchObject([{ event: "push_privacy_filter_degraded", fields: { reason } }]);
  expect(JSON.stringify(warnings)).not.toContain("secret-");
});
