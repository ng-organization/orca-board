// 验收测试：#1019（#1014 子单 1）AC1 / AC2 / AC5 的配置部分——仓库默认的 [quota_tools.<provider>] 额度工具目录、
// 经 loadServerConfig() 载入后能在 ServerConfig.quotaTools 上读到、本地 config.toml 深合并覆盖。
// 只看外面看得到的：defaults.toml 原文、loadServerConfig() 的返回值；载入后的字段名兼容 snake_case 与 camelCase。
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { containsQuotaLeakText } from "@orca-board/contract";
import { DEFAULTS_TOML_PATH } from "@orca-board/host-runtime";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { loadServerConfig } from "./config.ts";

type Bag = Readonly<Record<string, unknown>>;

const TOOL_FIELDS = [
  { toml: "tool_name", camel: "toolName" },
  { toml: "query_command", camel: "queryCommand" },
  { toml: "install_command", camel: "installCommand" },
] as const;

const CLAUDE_DEFAULT = {
  tool_name: "claude-swap",
  query_command: ["cswap", "list", "--json"],
  install_command: "uv tool install claude-swap",
} as const;

const AGY_DEFAULT = {
  tool_name: "agy-swap",
  query_command: ["agy-swap", "list", "--json"],
} as const;

function isBag(value: unknown): value is Bag {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bag(value: unknown): Bag {
  return isBag(value) ? value : {};
}

function defaultsQuotaTools(): Bag {
  return bag(parseToml(readFileSync(DEFAULTS_TOML_PATH, "utf8"))["quota_tools"]);
}

function loadedQuotaTools(configToml: string | null): Bag {
  const config = loadServerConfig({ env: { ORCA_HOME: "/tmp/orca-1019-quota-tools" }, readFileText: () => configToml });
  return bag(Reflect.get(config, "quotaTools"));
}

/** 把一个程序的工具配置统一成 snake_case 键（缺的键不出现）。 */
function toolOf(tools: Bag, provider: string): Record<string, unknown> {
  const entry = bag(tools[provider]);
  const pairs = TOOL_FIELDS.map((field) => [field.toml, entry[field.toml] ?? entry[field.camel]] as const);
  return Object.fromEntries(pairs.filter(([, value]) => value !== undefined && value !== null));
}

function hostRuntimeTsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((dirent) => {
    const full = join(dir, dirent.name);
    if (dirent.isDirectory()) return hostRuntimeTsFiles(full);
    return dirent.name.endsWith(".ts") ? [full] : [];
  });
}

function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((item: unknown) => stringsIn(item));
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap((item: unknown) => stringsIn(item));
  return [];
}

describe("#1019 AC1 默认配置完整可读", () => {
  it("AC1：defaults.toml 含 [quota_tools.claude_code] 的 tool_name / query_command / install_command", () => {
    expect(bag(defaultsQuotaTools()["claude_code"])).toEqual(CLAUDE_DEFAULT);
  });

  it("AC1：defaults.toml 含 [quota_tools.agy] 的 tool_name / query_command，且没有 install_command", () => {
    const agy = bag(defaultsQuotaTools()["agy"]);
    expect(agy).toEqual(AGY_DEFAULT);
    expect(Object.hasOwn(agy, "install_command")).toBe(false);
  });

  it("AC1：没有本地 config.toml 时，loadServerConfig() 的 quotaTools 带出 claude_code 与 agy 的默认工具信息", () => {
    const tools = loadedQuotaTools(null);
    expect(toolOf(tools, "claude_code")).toEqual(CLAUDE_DEFAULT);
    expect(toolOf(tools, "agy")).toEqual(AGY_DEFAULT);
  });

  it("AC1：packages/host-runtime/src 下所有 .ts 文件都不出现 quota_command 标识符", () => {
    const root = resolve(import.meta.dirname, "../../../../packages/host-runtime/src");
    const offenders = hostRuntimeTsFiles(root).filter((file) => readFileSync(file, "utf8").includes("quota_command"));
    expect(offenders).toEqual([]);
  });
});

describe("#1019 AC2 三层配置覆盖（配置载入层）", () => {
  it("AC2：本地 config.toml 只覆盖 [quota_tools.claude_code].install_command 时，其余键仍取默认（深合并）", () => {
    const toml = ["[quota_tools.claude_code]", 'install_command = "pipx install claude-swap"'].join("\n");
    expect(toolOf(loadedQuotaTools(toml), "claude_code")).toEqual({
      ...CLAUDE_DEFAULT,
      install_command: "pipx install claude-swap",
    });
    expect(toolOf(loadedQuotaTools(toml), "agy")).toEqual(AGY_DEFAULT);
  });

  it("AC2：本地 config.toml 新增 [quota_tools.codex] 后，loadServerConfig() 能读到 codex 的工具信息", () => {
    const toml = [
      "[quota_tools.codex]",
      'tool_name = "codex-quota-example"',
      'query_command = ["codex-quota-example", "--json"]',
      'install_command = "npm install -g codex-quota-example"',
    ].join("\n");
    expect(toolOf(loadedQuotaTools(toml), "codex")).toEqual({
      tool_name: "codex-quota-example",
      query_command: ["codex-quota-example", "--json"],
      install_command: "npm install -g codex-quota-example",
    });
  });
});

describe("#1019 AC5 配置中无真实账号、邮箱或家目录路径", () => {
  it("AC5：defaults.toml 的 [quota_tools] 里没有邮箱或未脱敏的家目录路径", () => {
    const values = stringsIn(defaultsQuotaTools());
    expect(values.length).toBeGreaterThan(0);
    expect(values.filter((value) => containsQuotaLeakText(value))).toEqual([]);
  });
});
