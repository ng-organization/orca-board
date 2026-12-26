import { readFileSync } from "node:fs";
import { DEFAULT_ORCHESTRATION_LIMITS } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import {
  ORCHESTRATION_DEFAULTS_TOML_PATH,
  OrchestrationConfigError,
  loadOrchestrationConfig,
  type LoadedOrchestrationConfig,
  type OrchestrationConfigIssue,
} from "../index.ts";

// #1028 验收测试（编排表 [limits] 与 [main_ahead] 监视配置及行号报错 · 三层加载部分）。小单没写死的地方这样定：
// - 本机覆写用 localOverrideToml 传文本、localOverridePath 传一个虚构路径；报错的 source 就是这个路径。
// - 加载结果 LoadedOrchestrationConfig 的 limits / mainAhead 用 camelCase 字段，mainAhead 每条带 id；
//   预写时类型上还没有这两个字段，所以按名字读。
// - 报错 path 沿用既有写法：TOML 的 snake_case 路径，按 id 的条目写 id，如 limits.stall_minutes、
//   main_ahead.demo.repo_dir；数组里的空元素写成 main_ahead.demo.ignore_patterns 或带下标 .1 都算对。
// - 缺必填字段时文件里没有那一行，行号落在 [main_ahead.demo] 这一块内（表头到块尾）即算准确；
//   用例里 at = null 表示这种情况。

const OVERRIDE_PATH = "/srv/orca/demo/orchestration.toml";
const DEFAULT_LIMITS = {
  stallMinutes: 20,
  backgroundWaitMinutes: 60,
  liaisonWaitMinutes: 20,
  parentWaitMinutes: 5,
  quotaRelaunchGapMinutes: 10,
  newGroupGraceSeconds: 180,
  supervisorIntervalSeconds: 30,
  gcSweepGapSeconds: 300,
  accountQuotaCapPct: 100,
  fiveHourQuotaCapPct: 90,
  burnBeforeResetHours: 12,
  borrowMinRemainingPct: 10,
  quotaMaxStaleSeconds: 1800,
  claimMaxFiles: 60,
  machineMaxLoadPerCore: 1.5,
  machineMinAvailableMemPct: 15,
  answerUndoSeconds: 10,
} as const;
const COMMENT = "# local orchestration override";
const DEMO_HEADER = "[main_ahead.demo]";
const DEMO_REPO = 'repo_dir = "/srv/repos/demo"';
const DEMO_DEPLOYED = 'deployed_dir = "/srv/deploy/demo"';
const DEMO_RESOLVED = {
  id: "demo",
  repoDir: "/srv/repos/demo",
  deployedDir: "/srv/deploy/demo",
  remote: "origin",
  branch: "main",
  ignorePatterns: ["docs/**", "*.md"],
} as const;

async function loadWith(lines: readonly string[]): Promise<LoadedOrchestrationConfig> {
  return loadOrchestrationConfig({ localOverrideToml: `${lines.join("\n")}\n`, localOverridePath: OVERRIDE_PATH });
}

const limitsOf = (config: LoadedOrchestrationConfig): unknown => Reflect.get(config, "limits");
const watchesOf = (config: LoadedOrchestrationConfig): unknown => Reflect.get(config, "mainAhead");

async function firstIssue(lines: readonly string[]): Promise<OrchestrationConfigIssue> {
  let caught: unknown = null;
  try {
    await loadWith(lines);
  } catch (error: unknown) {
    caught = error;
  }
  if (!(caught instanceof OrchestrationConfigError)) {
    const actual = caught instanceof Error ? `${caught.name}: ${caught.message}` : "加载成功";
    throw new Error(`预期抛出 OrchestrationConfigError，实际是 ${actual}`);
  }
  const [issue] = caught.issues;
  if (issue === undefined) throw new Error("OrchestrationConfigError.issues 为空");
  return issue;
}

function lineNumberOf(lines: readonly string[], needle: string): number {
  const index = lines.indexOf(needle);
  if (index < 0) throw new Error(`测试数据里找不到 ${needle}`);
  return index + 1;
}

describe("#1028 标准1：默认值与局部覆写", () => {
  it("#1028 标准1：无本机覆写时 limits 返回四项默认值，mainAhead 为空数组", async () => {
    const config = await loadOrchestrationConfig();
    expect(limitsOf(config)).toEqual(DEFAULT_LIMITS);
    expect(watchesOf(config)).toEqual([]);
  });

  it("#1028 标准1：本机只覆写 stall_minutes = 5 时其余三项保持默认，且 version 随之变化", async () => {
    const base = await loadOrchestrationConfig();
    const changed = await loadWith([COMMENT, "", "[limits]", "stall_minutes = 5"]);
    expect(limitsOf(changed)).toEqual({ ...DEFAULT_LIMITS, stallMinutes: 5 });
    expect(watchesOf(changed)).toEqual([]);
    expect(changed.version).not.toBe(base.version);
  });
});

describe("#1168 后台命令满多久叫醒上级", () => {
  it("#1168 本机只覆写 background_wait_minutes 时别的保持默认，上下边界都收", async () => {
    for (const minutes of [1, 30, 1440]) {
      const changed = await loadWith([COMMENT, "", "[limits]", `background_wait_minutes = ${String(minutes)}`]);
      expect(limitsOf(changed)).toEqual({ ...DEFAULT_LIMITS, backgroundWaitMinutes: minutes });
    }
  });
});

describe("#1965 等上级满多久（parent_wait_minutes）", () => {
  it("#1965 本机只覆写 parent_wait_minutes 时别的保持默认，上下边界都收", async () => {
    for (const minutes of [1, 5, 1440]) {
      const changed = await loadWith([COMMENT, "", "[limits]", `parent_wait_minutes = ${String(minutes)}`]);
      expect(limitsOf(changed)).toEqual({ ...DEFAULT_LIMITS, parentWaitMinutes: minutes });
    }
  });
});

describe("#1028 标准2：[main_ahead] 合并与默认过滤规则", () => {
  it("#1028 标准2：[main_ahead.demo] 只写 repo_dir 与 deployed_dir 时补齐 remote、branch、ignorePatterns", async () => {
    const config = await loadWith([COMMENT, "", DEMO_HEADER, DEMO_REPO, DEMO_DEPLOYED]);
    expect(watchesOf(config)).toEqual([DEMO_RESOLVED]);
  });

  it("#1028 标准2：显式写 ignore_patterns 时覆盖默认过滤规则", async () => {
    const config = await loadWith([DEMO_HEADER, DEMO_REPO, DEMO_DEPLOYED, 'ignore_patterns = ["docs/**", "README.md"]']);
    expect(watchesOf(config)).toEqual([{ ...DEMO_RESOLVED, ignorePatterns: ["docs/**", "README.md"] }]);
  });

  it("#1028 标准2：支持 [[main_ahead]] 数组表语法，每条按 id 合并并补默认值", async () => {
    const config = await loadWith([
      "[[main_ahead]]", 'id = "alpha"', 'repo_dir = "/srv/repos/alpha"', 'deployed_dir = "/srv/deploy/alpha"', "",
      "[[main_ahead]]", 'id = "beta"', 'repo_dir = "/srv/repos/beta"', 'deployed_dir = "/srv/deploy/beta"',
      'remote = "upstream"', 'branch = "release"',
    ]);
    const watches = watchesOf(config);
    expect(watches).toHaveLength(2);
    expect(watches).toEqual(expect.arrayContaining([
      { ...DEMO_RESOLVED, id: "alpha", repoDir: "/srv/repos/alpha", deployedDir: "/srv/deploy/alpha" },
      { ...DEMO_RESOLVED, id: "beta", repoDir: "/srv/repos/beta", deployedDir: "/srv/deploy/beta", remote: "upstream", branch: "release" },
    ]));
  });

  it("#1028 标准2：[[main_ahead]] 出现重复 id 时抛 OrchestrationConfigError，id 不重复时正常加载", async () => {
    const block = (id: string): readonly string[] => ["[[main_ahead]]", `id = "${id}"`, DEMO_REPO, DEMO_DEPLOYED, ""];
    expect(watchesOf(await loadWith([...block("demo"), ...block("other")]))).toHaveLength(2);
    const issue = await firstIssue([...block("demo"), ...block("demo")]);
    expect(issue.source).toBe(OVERRIDE_PATH);
    expect(issue.path).toMatch(/^main_ahead(?:\.|$)/u);
  });
});

interface InvalidCase {
  readonly label: string;
  readonly lines: readonly string[];
  readonly at: string | null;
  readonly path: RegExp;
}

const LIMITS_HEAD = [COMMENT, "", "[limits]"] as const;
type LimitsCase = InvalidCase & { readonly at: string };
const limitsCase = (label: string, bad: string, path: RegExp): LimitsCase => ({ label, lines: [...LIMITS_HEAD, bad], at: bad, path });

const LIMITS_CASES: readonly LimitsCase[] = [
  limitsCase("写 0（stall_minutes = 0）", "stall_minutes = 0", /^limits\.stall_minutes$/u),
  limitsCase("写 0（background_wait_minutes = 0）", "background_wait_minutes = 0", /^limits\.background_wait_minutes$/u),
  limitsCase("写小数（background_wait_minutes = 1.5）", "background_wait_minutes = 1.5", /^limits\.background_wait_minutes$/u),
  limitsCase("超上限（background_wait_minutes = 1441）", "background_wait_minutes = 1441", /^limits\.background_wait_minutes$/u),
  limitsCase("写 0（parent_wait_minutes = 0）", "parent_wait_minutes = 0", /^limits\.parent_wait_minutes$/u),
  limitsCase("写小数（parent_wait_minutes = 1.5）", "parent_wait_minutes = 1.5", /^limits\.parent_wait_minutes$/u),
  limitsCase("超上限（parent_wait_minutes = 1441）", "parent_wait_minutes = 1441", /^limits\.parent_wait_minutes$/u),
  limitsCase("写负数（new_group_grace_seconds = -1）", "new_group_grace_seconds = -1", /^limits\.new_group_grace_seconds$/u),
  limitsCase("写小数（quota_relaunch_gap_minutes = 1.5）", "quota_relaunch_gap_minutes = 1.5", /^limits\.quota_relaunch_gap_minutes$/u),
  limitsCase("超上限（stall_minutes = 2000）", "stall_minutes = 2000", /^limits\.stall_minutes$/u),
  limitsCase("超上限（supervisor_interval_seconds = 601）", "supervisor_interval_seconds = 601", /^limits\.supervisor_interval_seconds$/u),
  limitsCase("写未知键（stall_minute = 5）", "stall_minute = 5", /^limits\.stall_minute$/u),
];

const DEMO_HEAD = [COMMENT, "", DEMO_HEADER] as const;
const MAIN_AHEAD_CASES: readonly InvalidCase[] = [
  { label: "缺必填 repo_dir", lines: [...DEMO_HEAD, DEMO_DEPLOYED], at: null, path: /^main_ahead\.demo\.repo_dir$/u },
  { label: "缺必填 deployed_dir", lines: [...DEMO_HEAD, DEMO_REPO], at: null, path: /^main_ahead\.demo\.deployed_dir$/u },
  {
    label: "写非法键（repo_path）",
    lines: [...DEMO_HEAD, DEMO_REPO, DEMO_DEPLOYED, 'repo_path = "/srv/repos/demo"'],
    at: 'repo_path = "/srv/repos/demo"',
    path: /^main_ahead\.demo\.repo_path$/u,
  },
  {
    label: "ignore_patterns 含空字符串元素",
    lines: [...DEMO_HEAD, DEMO_REPO, DEMO_DEPLOYED, 'ignore_patterns = ["docs/**", ""]'],
    at: 'ignore_patterns = ["docs/**", ""]',
    path: /^main_ahead\.demo\.ignore_patterns(?:\.1)?$/u,
  },
];

describe("#1028 标准3：非法配置精确报行号", () => {
  it.each(LIMITS_CASES)("#1028 标准3：[limits] $label 时 issues[0] 的 source、行号、path 准确", async ({ lines, at, path }) => {
    const issue = await firstIssue(lines);
    expect(issue.source).toBe(OVERRIDE_PATH);
    expect(issue.line).toBe(lineNumberOf(lines, at));
    expect(issue.path).toMatch(path);
  });

  it.each(MAIN_AHEAD_CASES)("#1028 标准3：[main_ahead.demo] $label 时 issues[0] 的 source、行号、path 准确", async ({ lines, at, path }) => {
    const issue = await firstIssue(lines);
    const low = lineNumberOf(lines, at ?? DEMO_HEADER);
    const high = at === null ? lines.length : low;
    expect(issue.source).toBe(OVERRIDE_PATH);
    expect(issue.line ?? 0).toBeGreaterThanOrEqual(low);
    expect(issue.line ?? 0).toBeLessThanOrEqual(high);
    expect(issue.path).toMatch(path);
  });
});

const bundled = readFileSync(ORCHESTRATION_DEFAULTS_TOML_PATH, "utf8");

describe("一张单最多占多少文件：limits.claim_max_files（标准 3）", () => {
  it("自带的默认表写着 60，读出来就是 60", async () => {
    expect(bundled).toMatch(/^claim_max_files = 60$/mu);
    expect((await loadOrchestrationConfig()).limits).toMatchObject({ claimMaxFiles: 60 });
  });

  it("默认表里没配这一项：读配置时就报错", async () => {
    const without = bundled.replace(/^claim_max_files = .*\n/mu, "");
    expect(without).not.toBe(bundled);
    const loading = loadOrchestrationConfig({ defaultsToml: without });
    await expect(loading).rejects.toThrow(OrchestrationConfigError);
    await expect(loading).rejects.toMatchObject({ issues: [{ source: "orchestration-tables.toml", path: "limits.claim_max_files" }] });
  });

  it.each([1, 200])("本机改成 %d 就读出 %d，版本号跟着变", async (value) => {
    const changed = await loadWith(["[limits]", `claim_max_files = ${String(value)}`]);
    expect(changed.limits).toMatchObject({ claimMaxFiles: value });
    expect(changed.version).not.toBe((await loadOrchestrationConfig()).version);
  });

  it.each(["0", "-1", "1.5", '"60"'])("写成 %s：报错指到本机那一行", async (value) => {
    expect(await firstIssue(["[limits]", `claim_max_files = ${value}`])).toMatchObject({ source: OVERRIDE_PATH, line: 2, path: "limits.claim_max_files" });
  });
});

// 先写一个合法的别项，报错行号要落在写错的那一行，不是 [limits] 表头或第一项。
const machineLines = (key: string, value: string): readonly string[] => [...LIMITS_HEAD, "stall_minutes = 5", `${key} = ${value}`];

/** 依次写进本机覆盖，返回每次读出来的那一项。 */
async function readBack(key: string, field: string, values: readonly number[]): Promise<readonly unknown[]> {
  const read: unknown[] = [];
  for (const value of values) read.push(Reflect.get((await loadWith(machineLines(key, String(value)))).limits, field));
  return read;
}

describe("电脑忙不忙的两项界线：machine_max_load_per_core、machine_min_available_mem_pct", () => {
  it("标准 1、5：默认表写着 1.5 和 15，不加本机覆盖读出与 DEFAULT_LIMITS 一致的值", async () => {
    expect(bundled).toMatch(/^machine_max_load_per_core = 1\.5$/mu);
    expect(bundled).toMatch(/^machine_min_available_mem_pct = 15$/mu);
    expect((await loadOrchestrationConfig()).limits).toEqual(DEFAULT_LIMITS);
    expect(DEFAULT_ORCHESTRATION_LIMITS).toEqual(DEFAULT_LIMITS);
  });

  it("标准 2：每核负载收 0.1 和 10.0 两端，超出范围或写成字符串时指到那一行", async () => {
    // 先验两端收得下：这一项还不认识时，下面的拒绝会因为「未知键」假通过。
    expect(await readBack("machine_max_load_per_core", "machineMaxLoadPerCore", [0.1, 10])).toEqual([0.1, 10]);
    for (const value of ["0.09", "10.01", '"1.5"']) {
      const lines = machineLines("machine_max_load_per_core", value);
      expect(await firstIssue(lines), value).toMatchObject({ source: OVERRIDE_PATH, line: lines.length, path: "limits.machine_max_load_per_core" });
    }
  });

  it("标准 2：可用内存收 1 和 90 两端，超出范围、写小数或字符串时指到那一行", async () => {
    // 先验两端收得下：这一项还不认识时，下面的拒绝会因为「未知键」假通过。
    expect(await readBack("machine_min_available_mem_pct", "machineMinAvailableMemPct", [1, 90])).toEqual([1, 90]);
    for (const value of ["0", "91", "15.5", '"15"']) {
      const lines = machineLines("machine_min_available_mem_pct", value);
      expect(await firstIssue(lines), value).toMatchObject({ source: OVERRIDE_PATH, line: lines.length, path: "limits.machine_min_available_mem_pct" });
    }
  });

  it("标准 3：本机覆盖改这两项，读到的是改后的值", async () => {
    const changed = await loadWith(["[limits]", "machine_max_load_per_core = 2.5", "machine_min_available_mem_pct = 30"]);
    expect(changed.limits).toEqual({ ...DEFAULT_LIMITS, machineMaxLoadPerCore: 2.5, machineMinAvailableMemPct: 30 });
  });

  it("标准 4：默认表缺任一项时读配置就报错，指明缺的是哪一项", async () => {
    for (const key of ["machine_max_load_per_core", "machine_min_available_mem_pct"]) {
      const without = bundled.replace(new RegExp(`^${key} = .*\\n`, "mu"), "");
      expect(without, `默认表里没有 ${key}`).not.toBe(bundled);
      await expect(loadOrchestrationConfig({ defaultsToml: without })).rejects.toMatchObject({
        issues: [{ source: "orchestration-tables.toml", path: `limits.${key}` }],
      });
    }
  });
});
