import { basename } from "node:path";
import { expect, it } from "vitest";
import { ConfigValidationError, loadServerConfig } from "../adapters/config.ts";

// #1106 验收 AC-1（读配置这一层，纯内存）：本机配置 `[board].machine_name` 和环境变量 `ORCA_MACHINE_NAME`。
// - 写了合法的显示名：读配置不报错，读出来的配置里带着这个值；两处都写时用环境变量的值（决定第 40 条：环境变量最优先）。
// - 写成空白、内部代号（m1、M12 这类，不分大小写）或超过 120 个字：读配置直接抛 ConfigValidationError，指出 config.toml 第几行、带改法提示。
// 只看 loadServerConfig 的结果和抛出的错误，不管显示名放在配置对象的哪个字段。
// 「没配时取系统电脑名并去掉 .local」「AI、普通终端、等登录问题都带上显示名」要起后台才看得到，
// 在 board-header-machine-name.e2e.test.ts 里验（单元测试不许起子进程，后台要起 hc 中转进程）。

const VIRTUAL_HOME = "/virtual/orca-1106-config";

interface Issue {
  readonly source: string;
  readonly line: number | null;
  readonly path: string;
  readonly hint: string;
}

function load(toml: string | null, env: Readonly<Record<string, string>> = {}): ReturnType<typeof loadServerConfig> {
  return loadServerConfig({
    env: { ORCA_HOME: VIRTUAL_HOME, ...env },
    readFileText: (filePath) => (basename(filePath) === "config.toml" ? toml : null),
  });
}

function issuesOf(toml: string): readonly Issue[] {
  try {
    load(toml);
  } catch (err: unknown) {
    if (err instanceof ConfigValidationError) return err.issues;
    throw err;
  }
  return [];
}

function boardToml(value: string): string {
  return ["# 本机配置", "[board]", `machine_name = ${value}`].join("\n");
}

it("[AC-1] 合法的 [board].machine_name 读配置不报错，读出来的配置里带着这个显示名", () => {
  expect(issuesOf(boardToml('"studio-desk"'))).toEqual([]);
  expect(JSON.stringify(load(boardToml('"studio-desk"'))), "读出的配置带着 studio-desk").toContain('"studio-desk"');
});

it("[AC-1] 环境变量 ORCA_MACHINE_NAME 比配置文件优先；只写环境变量也生效", () => {
  const both = JSON.stringify(load(boardToml('"desk-override"'), { ORCA_MACHINE_NAME: "lab-tower" }));
  expect(both, "两处都写时用环境变量的值").toContain('"lab-tower"');
  expect(both, "两处都写时不再用配置文件的值").not.toContain("desk-override");
  expect(JSON.stringify(load(null, { ORCA_MACHINE_NAME: "lab-tower" })), "只写环境变量").toContain('"lab-tower"');
});

it("[AC-1] 都没写时读配置不报错，也不会把内部代号 m1 当显示名", () => {
  expect(() => load(null)).not.toThrow();
  expect(JSON.stringify(load(null).board)).not.toMatch(/"m[1-9]\d*"/iu);
});

it.each([
  ["空字符串", '""'],
  ["只有空白", '"   "'],
  ["内部代号 m1", '"m1"'],
  ["内部代号 M12（不分大小写）", '"M12"'],
  ["超过 120 个字", `"${"d".repeat(121)}"`],
])("[AC-1] [board].machine_name 写成%s：读配置直接报错，指出 config.toml 第 3 行并给改法", (label, value) => {
  const issues = issuesOf(boardToml(value));
  const hit = issues.find((issue) => issue.path.includes("machine_name"));
  expect(hit, `${label}：应报 machine_name 这一项写错：${JSON.stringify(issues)}`).toBeDefined();
  expect(hit?.line, `${label}：报错指出第 3 行：${JSON.stringify(hit)}`).toBe(3);
  expect(basename(hit?.source ?? ""), `${label}：报错指出是哪个配置文件`).toBe("config.toml");
  expect(hit?.hint.trim().length ?? 0, `${label}：带改法提示：${JSON.stringify(hit)}`).toBeGreaterThan(0);
});
