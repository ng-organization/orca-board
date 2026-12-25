import { describe, expect, it } from "vitest";
import * as charters from "./index.ts";

// #785 验收测试（章程包表驱动）。测试即约定，小单没写死的地方这样定：
// - DEFAULT_ROLE_CHARTERS 按角色标识给内置角色的默认章程正文；
// - renderRoleLaunchAssets({ role: 角色表的一行, program: AI 程序表的一行, roleDirPath,
//   settingsFilePath, cwd })，两行都用契约的 camelCase 字段；自定义角色的章程放在行里的 charter。
// 预写时这些新写法还不存在，所以按名字现取导出、把渲染结果整体转成文本来查。

type Row = Readonly<Record<string, unknown>>;

const BUILTIN_ROLES = ["liaison", "dispatcher", "verifier", "lead", "worker", "reviewer"] as const;
const CUSTOM_CHARTER = "# Security Reviewer Charter\n- Review every diff for injection and secret handling.";

function exported(name: string): unknown {
  const value: unknown = Reflect.get(charters, name);
  if (value === undefined) throw new Error(`@orca-board/charters 没有导出 ${name}`);
  return value;
}

function defaultCharter(id: string): string {
  const table = exported("DEFAULT_ROLE_CHARTERS");
  const text: unknown = typeof table === "object" && table !== null ? Reflect.get(table, id) : undefined;
  if (typeof text !== "string") throw new Error(`DEFAULT_ROLE_CHARTERS 没有 ${id} 的默认章程`);
  return text;
}

function program(id: string, adapter: string, mode: string, extra: Row = {}): Row {
  return {
    id,
    mode,
    defaultMachine: "m1",
    adapter,
    modelVendorRules: { claude: "anthropic", gemini: "google", gpt: "openai" },
    statusReporting: "osc7501",
    ...extra,
  };
}

const PROGRAMS: readonly { readonly adapter: string; readonly row: Row; readonly model: string }[] = [
  { adapter: "builtin:claude_code", row: program("claude_code", "builtin:claude_code", "cli"), model: "claude-opus-5-5" },
  { adapter: "builtin:agy", row: program("agy", "builtin:agy", "cli"), model: "gemini-4-neon-high" },
  { adapter: "builtin:codex", row: program("codex", "builtin:codex", "cli"), model: "gpt-5.5-codex" },
  {
    adapter: "builtin:gemini_app",
    row: program("gemini_app", "builtin:gemini_app", "gemini_app", { statusReporting: "unknown" }),
    model: "gemini-4-neon-high",
  },
  {
    adapter: "custom",
    row: program("my_tool", "custom", "cli", { command: ["my-tool", "--model", "{model}"], statusReporting: "unknown" }),
    model: "acme-coder-1",
  },
];

const ROLE_EXTRAS: readonly { readonly role: string; readonly extra: Row }[] = [
  { role: "lead", extra: { canSpawnChildren: true } },
  { role: "reviewer", extra: { mustDifferVendorFrom: ["worker"] } },
  { role: "dispatcher", extra: { layer: 1, canSpawnChildren: true } },
  { role: "security_reviewer", extra: { charter: CUSTOM_CHARTER } },
];

function roleRow(id: string, target: (typeof PROGRAMS)[number], extra: Row): Row {
  return {
    id,
    layer: 2,
    displayName: `${id} role`,
    summary: `Acts as ${id}.`,
    invocation: target.row["mode"],
    aiProgram: target.row["id"],
    model: target.model,
    canSpawnChildren: false,
    mustDifferVendorFrom: [],
    escalateQuestionsToParent: false,
    toolPolicy: "read_only",
    ...extra,
  };
}

function render(role: Row, programRow: Row): string {
  const fn = exported("renderRoleLaunchAssets");
  if (typeof fn !== "function") throw new Error("renderRoleLaunchAssets 不是函数");
  const input = {
    role,
    program: programRow,
    roleDirPath: "/workspace/.orca-role",
    settingsFilePath: "/workspace/.orca-role/settings.json",
    cwd: "/workspace/repo",
  };
  const assets: unknown = Reflect.apply(fn, undefined, [input]);
  if (typeof assets !== "object" || assets === null) throw new Error("renderRoleLaunchAssets 没返回启动资产对象");
  return JSON.stringify(assets);
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/u)[0] ?? "";
}

function expectedTokens(role: string, target: (typeof PROGRAMS)[number]): readonly string[] {
  const charter = role === "security_reviewer" ? CUSTOM_CHARTER : defaultCharter(role);
  const tokens = [JSON.stringify(firstLine(charter)).slice(1, -1)];
  if (target.adapter === "custom") return [...tokens, "my-tool", "unknown"];
  return target.adapter === "builtin:gemini_app" ? tokens : [...tokens, target.model];
}

const CASES = PROGRAMS.flatMap((target) =>
  ROLE_EXTRAS.map(({ role, extra }) => ({ adapter: target.adapter, role, target, extra })),
);

describe("验收 5：packages/charters 表驱动", () => {
  it("验收5-内置 6 角色都有默认章程，且每份均 ≤ 150 行", () => {
    for (const id of BUILTIN_ROLES) {
      const text = defaultCharter(id).trim();
      expect(text.length, id).toBeGreaterThan(0);
      expect(text.split(/\r?\n/u).length, id).toBeLessThanOrEqual(150);
    }
  });

  it("#1854-负责人默认章程不再写 Stay on the controller machine", () => {
    expect(defaultCharter("lead")).not.toContain("Stay on the controller machine");
  });

  it.each(CASES)("验收5-用 $adapter 渲染 $role 的启动资产", ({ role, target, extra }) => {
    const rendered = render(roleRow(role, target, extra), target.row);
    for (const token of expectedTokens(role, target)) {
      expect(rendered, token).toContain(token);
    }
    expect(rendered.includes(role) || rendered.includes(role.replaceAll("_", "-"))).toBe(true);
  });
});
