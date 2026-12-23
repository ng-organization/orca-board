import { posix } from "node:path";
import type { RoleId } from "@orca-board/contract";
import { resolveRoleCharterBundle } from "./defaults.ts";
import { getToolPolicyPreset } from "./policies.ts";
import type {
  RenderRoleAssetsInput,
  RenderedRoleLaunchAssets,
  RoleCharterBundle,
  ToolPolicyPreset,
} from "./types.ts";

const AGY_EMBEDDED_EFFORT_PATTERN =
  /(?:\((?:minimal|low|medium|high|max)\)|(?:^|[-_\s])(?:minimal|low|medium|high|max))$/iu;

export const CLAUDE_NO_TELEMETRY_ENV: Readonly<Record<string, string>> = {
  DISABLE_TELEMETRY: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
};

export function buildRoleAgentName(role: RoleId): string {
  return `orca-${role.replaceAll("_", "-")}`;
}

/**
 * Spike #108 verified that passing `--effort` alongside an agy model label
 * that already encodes its effort tier (e.g. "Gemini 4 Neon (High)") fails.
 */
export function hasEmbeddedAgyEffortTier(model: string): boolean {
  return AGY_EMBEDDED_EFFORT_PATTERN.test(model.trim());
}

function formatYamlStringList(key: string, items: readonly string[]): string {
  if (items.length === 0) {
    return `${key}: []`;
  }
  return `${key}:\n${items.map((item) => `  - ${JSON.stringify(item)}`).join("\n")}`;
}

function buildAgentMarkdown(params: {
  readonly agentName: string;
  readonly description: string;
  readonly tools: readonly string[];
  readonly bundle: RoleCharterBundle;
}): string {
  const frontmatter = [
    "---",
    `name: ${JSON.stringify(params.agentName)}`,
    `description: ${JSON.stringify(params.description)}`,
    formatYamlStringList("tools", params.tools),
    "---",
  ].join("\n");
  return `${frontmatter}\n\n${params.bundle.commonRules}\n\n${params.bundle.roleCharter}\n`;
}

function buildPlainRoleMarkdown(
  agentName: string,
  summary: string,
  bundle: RoleCharterBundle,
): string {
  return `<!-- role: ${agentName} -->\n<!-- summary: ${summary} -->\n\n${bundle.commonRules}\n\n${bundle.roleCharter}\n`;
}

interface RenderContext {
  readonly input: RenderRoleAssetsInput;
  readonly agentName: string;
  readonly preset: ToolPolicyPreset;
  readonly bundle: RoleCharterBundle;
}

function baseResult(
  ctx: RenderContext,
  overrideStatus?: "osc7501" | "unknown",
): Omit<
  RenderedRoleLaunchAssets,
  "command" | "files" | "settingsJson" | "cliArgs" | "providerEnv"
> {
  return {
    roleId: ctx.input.role.id,
    programId: ctx.input.program.id,
    adapter: ctx.input.program.adapter,
    statusReporting: overrideStatus ?? ctx.input.program.statusReporting,
    agentName: ctx.agentName,
  };
}

/** 角色目录里放通用规矩和章程的文件，由 `--append-system-prompt-file` 指过去。 */
const CLAUDE_CHARTER_FILE = "role-charter.md";

/** `--agents` 进启动命令，同机别的账号看进程列表就能读到，所以说明写死，不放使用者写的章程、简介（ADR 0018）。 */
const CLAUDE_AGENT_NOTE = "Act in the role defined by the charter in this system prompt.";

/** 工具清单随 `--agents` 给，不写成角色定义文件：Claude 带 `--add-dir` 才认得那种文件，带了就停在确认框上。 */
function buildClaudeAgentsJson(
  agentName: string,
  { tools, disallowedTools }: ToolPolicyPreset["claude"],
): string {
  return JSON.stringify({
    [agentName]: {
      description: CLAUDE_AGENT_NOTE,
      prompt: CLAUDE_AGENT_NOTE,
      tools,
      ...(disallowedTools.length > 0 ? { disallowedTools } : {}),
    },
  });
}

function renderClaudeAssets(ctx: RenderContext): RenderedRoleLaunchAssets {
  const { input, agentName, preset, bundle } = ctx;
  const settingsObj: Record<string, unknown> = {
    permissions: {
      allow: [...preset.claude.allow],
      deny: [...preset.claude.deny],
      additionalDirectories: [input.roleDirPath],
    },
    ...(input.claudeHooks !== undefined ? { hooks: input.claudeHooks } : {}),
    // Roles sit idle waiting for checks and reviews; compacting early there loses decisions already made.
    idleCompaction: false,
  };
  const cliArgs: string[] = [
    "--agents",
    buildClaudeAgentsJson(agentName, preset.claude),
    "--agent",
    agentName,
    "--append-system-prompt-file",
    posix.join(input.roleDirPath, CLAUDE_CHARTER_FILE),
    "--model",
    input.role.model,
    ...(input.effort !== undefined ? ["--effort", input.effort] : []),
    "--permission-mode",
    preset.claude.permissionMode,
    "--settings",
    input.settingsFilePath,
  ];
  return {
    ...baseResult(ctx),
    command: ["claude", ...cliArgs],
    files: [
      {
        relativePath: CLAUDE_CHARTER_FILE,
        content: `${bundle.commonRules}\n\n${bundle.roleCharter}\n`,
        mode: 0o600,
      },
    ],
    settingsJson: `${JSON.stringify(settingsObj, null, 2)}\n`,
    cliArgs,
    providerEnv: CLAUDE_NO_TELEMETRY_ENV,
  };
}

function renderAgyAssets(ctx: RenderContext): RenderedRoleLaunchAssets {
  const { input, agentName, preset, bundle } = ctx;
  // Spike #108: never emit deprecated `enableTelemetry` in agy --settings.
  const settingsObj: Record<string, unknown> = {
    permissions: {
      allow: [...preset.agy.allow],
      deny: [...preset.agy.deny],
    },
    agentMode: preset.agy.agentMode,
    toolPermission: preset.agy.toolPermission,
    enableTerminalSandbox: false,
    trustedWorkspaces: [input.cwd],
  };
  const effortArg =
    input.effort !== undefined && !hasEmbeddedAgyEffortTier(input.role.model)
      ? ["--effort", input.effort]
      : [];
  const cliArgs: string[] = [
    "--add-dir",
    input.roleDirPath,
    "--agent",
    agentName,
    "--model",
    input.role.model,
    ...effortArg,
    "--settings",
    input.settingsFilePath,
    ...(input.logFilePath !== undefined
      ? ["--log-file", input.logFilePath]
      : []),
  ];
  return {
    ...baseResult(ctx),
    command: ["agy", ...cliArgs],
    files: [
      {
        relativePath: `.agents/agents/${agentName}/agent.md`,
        content: buildAgentMarkdown({
          agentName,
          description: input.role.summary,
          tools: preset.agy.tools,
          bundle,
        }),
        mode: 0o600,
      },
    ],
    settingsJson: `${JSON.stringify(settingsObj, null, 2)}\n`,
    cliArgs,
    providerEnv: {},
  };
}

function renderCodexAssets(ctx: RenderContext): RenderedRoleLaunchAssets {
  const { input, agentName, preset, bundle } = ctx;
  const instructions = `${bundle.commonRules}\n\n${bundle.roleCharter}`;
  const cliArgs: string[] = [
    "--model", input.role.model, "--cd", input.cwd,
    "--sandbox", preset.codex.sandbox,
    "--ask-for-approval", preset.codex.askForApproval,
    "--config", `developer_instructions=${JSON.stringify(instructions)}`,
  ];
  const settingsObj: Record<string, unknown> = {
    role: input.role.id, toolPolicy: preset.toolPolicy, model: input.role.model,
    sandbox: preset.codex.sandbox, askForApproval: preset.codex.askForApproval,
    statusReporting: input.program.statusReporting,
  };
  return {
    ...baseResult(ctx),
    command: ["codex", ...cliArgs],
    files: [{ relativePath: `.codex/agents/${agentName}.md`, content: buildPlainRoleMarkdown(agentName, input.role.summary, bundle), mode: 0o600 }],
    settingsJson: `${JSON.stringify(settingsObj, null, 2)}\n`,
    cliArgs,
    providerEnv: {},
  };
}

function renderGeminiAppAssets(ctx: RenderContext): RenderedRoleLaunchAssets {
  const { input, agentName, preset, bundle } = ctx;
  const settingsObj: Record<string, unknown> = {
    mode: "gemini_app",
    role: input.role.id,
    toolPolicy: preset.toolPolicy,
    statusReporting: "unknown",
  };
  return {
    ...baseResult(ctx, "unknown"),
    command: [],
    files: [
      {
        relativePath: `gemini-app/${agentName}.md`,
        content: buildPlainRoleMarkdown(agentName, input.role.summary, bundle),
        mode: 0o600,
      },
    ],
    settingsJson: `${JSON.stringify(settingsObj, null, 2)}\n`,
    cliArgs: [],
    providerEnv: {},
  };
}

function renderCustomAssets(ctx: RenderContext): RenderedRoleLaunchAssets {
  const { input, agentName, preset, bundle } = ctx;
  const template = input.program.command;
  if (template === undefined || template.length === 0) {
    throw new Error(
      `Custom AI program "${input.program.id}" requires a non-empty command template`,
    );
  }
  const command = template.map((part) =>
    part.replaceAll("{model}", input.role.model),
  );
  const settingsObj: Record<string, unknown> = {
    role: input.role.id,
    adapter: "custom",
    toolPolicy: preset.toolPolicy,
    command,
    statusReporting: "unknown",
  };
  return {
    ...baseResult(ctx, "unknown"),
    command,
    files: [
      {
        relativePath: `custom/${agentName}.md`,
        content: buildPlainRoleMarkdown(agentName, input.role.summary, bundle),
        mode: 0o600,
      },
    ],
    settingsJson: `${JSON.stringify(settingsObj, null, 2)}\n`,
    cliArgs: command.slice(1),
    providerEnv: {},
  };
}

export function renderRoleLaunchAssets(
  input: RenderRoleAssetsInput,
): RenderedRoleLaunchAssets {
  const ctx: RenderContext = {
    input,
    agentName: buildRoleAgentName(input.role.id),
    preset: getToolPolicyPreset(input.role.toolPolicy),
    bundle: resolveRoleCharterBundle(
      input.role.id,
      input.role.charter,
      input.charter,
      input.role.rootRoleId,
    ),
  };
  switch (input.program.adapter) {
    case "builtin:claude_code":
      return renderClaudeAssets(ctx);
    case "builtin:agy":
      return renderAgyAssets(ctx);
    case "builtin:codex":
      return renderCodexAssets(ctx);
    case "builtin:gemini_app":
      return renderGeminiAppAssets(ctx);
    case "custom":
      return renderCustomAssets(ctx);
  }
}
