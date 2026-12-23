// Claude 角色的定义随启动参数给，不加工作目录：带着 --add-dir 起，Claude 会停在「加目录」确认框上，
// 第一句话也被框吃掉。角色目录改写进只管这一次的设置。agy 没有这个框，不带 --add-dir 又认不出角色，参数原样不变。
import {
  parseJson,
  type AiProgramEntry,
  type RoleEntry,
  type ToolPolicy,
} from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_COMMON_RULES, renderRoleLaunchAssets, type RenderedRoleLaunchAssets } from "./index.ts";

const ROLE_DIR = "/tmp/orca-role.Ab12Cd34Ef";
const SETTINGS_FILE = `${ROLE_DIR}/role-settings.json`;
const CWD = "/workspace/repo";
const CHARTER = [
  "# 安全审查章程",
  "- **结论先行。**每处改动都写清“影响谁”，中英混排 like `orca report` 照抄。",
  `- 引号 " 和 '、反引号 \`、美元 $HOME、反斜杠 \\、尖括号 <x> 都要原样送到。`,
  "- 最后一行也不能丢。",
].join("\n");

const AgentsArgSchema = z.record(z.string(), z.object({
  description: z.string().min(1),
  prompt: z.string(),
  tools: z.array(z.string()),
  disallowedTools: z.array(z.string()).optional(),
}));
const SettingsSchema = z.object({
  permissions: z.object({
    allow: z.array(z.string()),
    deny: z.array(z.string()),
    additionalDirectories: z.array(z.string()).optional(),
  }),
});

function launch(adapter: "claude_code" | "agy", model: string, toolPolicy: ToolPolicy): RenderedRoleLaunchAssets {
  const program: AiProgramEntry = {
    id: adapter, adapter: `builtin:${adapter}`, mode: "cli", defaultMachine: "m1",
    modelVendorRules: { claude: "anthropic", gemini: "google" }, statusReporting: "osc7501",
  };
  const role: RoleEntry = {
    id: "security_reviewer", layer: 2, displayName: "安全审查", summary: "Reviews every diff.",
    invocation: "cli", aiProgram: adapter, model, charter: CHARTER, toolPolicy,
    canSpawnChildren: false, mustDifferVendorFrom: [], escalateQuestionsToParent: false,
  };
  return renderRoleLaunchAssets({ role, program, roleDirPath: ROLE_DIR, settingsFilePath: SETTINGS_FILE, cwd: CWD });
}

/** 启动命令里某个参数后面的值；没带或带了两次都算错。 */
function argValue(command: readonly string[], flag: string): string {
  expect(command.filter((arg) => arg === flag), `启动命令里 ${flag} 要正好出现一次`).toHaveLength(1);
  return command[command.indexOf(flag) + 1] ?? "";
}

const CLAUDE_POLICIES = [
  { toolPolicy: "read_only", tools: ["Read", "Glob", "Grep", "Bash"], disallowed: ["Edit", "Write", "NotebookEdit"] },
  { toolPolicy: "verifier", tools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash"], disallowed: ["NotebookEdit"] },
  { toolPolicy: "worker", tools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash"], disallowed: [] },
] as const;

describe("Claude 角色启动时不停在加目录确认框上", () => {
  it.each(CLAUDE_POLICIES)("标准 1、4：$toolPolicy 角色的启动命令不带 --add-dir", ({ toolPolicy }) => {
    const { command, cliArgs } = launch("claude_code", "claude-opus-5-6", toolPolicy);
    expect(command[0]).toBe("claude");
    for (const args of [command, cliArgs]) {
      expect(args.filter((arg) => arg.startsWith("--add-dir"))).toEqual([]);
    }
  });

  it.each(CLAUDE_POLICIES)(
    "标准 3：$toolPolicy 角色的完整章程和工具清单随 --agents 给到，--agent 选的就是它",
    ({ toolPolicy, tools, disallowed }) => {
      const { command } = launch("claude_code", "claude-opus-5-6", toolPolicy);
      const agents = parseJson(argValue(command, "--agents"), AgentsArgSchema);
      const selected = agents[argValue(command, "--agent")];
      expect(selected?.prompt).toContain(DEFAULT_COMMON_RULES);
      expect(selected?.prompt).toContain(CHARTER);
      expect(selected?.tools).toEqual(tools);
      expect(selected?.disallowedTools ?? []).toEqual(disallowed);
    },
  );

  it("标准 3：角色目录写进只管这一次的设置，只读角色在设置里照样禁止改文件", () => {
    const { command, settingsJson } = launch("claude_code", "claude-opus-5-6", "read_only");
    expect(argValue(command, "--settings")).toBe(SETTINGS_FILE);
    const { permissions } = parseJson(settingsJson, SettingsSchema);
    expect(permissions.additionalDirectories).toEqual([ROLE_DIR]);
    expect(permissions.deny).toEqual(["Edit", "Write", "NotebookEdit"]);
  });
});

describe("agy 角色的启动参数原样不变", () => {
  it("标准 3：照旧带 --add-dir，角色定义还在角色目录的文件里", () => {
    const { command, files } = launch("agy", "gemini-4-neon-high", "read_only");
    expect(command).toEqual([
      "agy", "--add-dir", ROLE_DIR, "--agent", "orca-security-reviewer",
      "--model", "gemini-4-neon-high", "--settings", SETTINGS_FILE,
    ]);
    expect(files.map((file) => file.relativePath)).toEqual([".agents/agents/orca-security-reviewer/agent.md"]);
    expect(files[0]?.content).toContain(CHARTER);
  });
});
