import type { ToolPolicy } from "@orca-board/contract";
import { CLAUDE_SECRET_READ_DENY } from "./claude-read-deny.ts";
import type {
  AgyRolePermissionPolicy,
  ClaudeRolePermissionPolicy,
  ToolPolicyPreset,
} from "./types.ts";

// agy 的规则照它的官方权限说明写（https://antigravity.google/docs/permissions.md）：
// 命令按词比前缀，不认星号；`regex:` 每个词各自整个匹配；工具要带括号，`write_file(*)` 连 `edit_file` 一起管。
// 带 `$(…)` 的命令拿 `regex:` 比整行，所以放行的正则不写 `.*`，免得把藏在里面的命令一起放过去。

/** 工人不问人就能跑的 git 子命令。`push` 故意不列，每次问人。 */
const AGY_WORKER_GIT_SUBCOMMANDS = [
  "status",
  "diff",
  "log",
  "show",
  "blame",
  "ls-files",
  "rev-parse",
  "merge-base",
  "add",
  "commit",
  "restore",
  "switch",
  "checkout",
  "branch",
  "stash",
  "fetch",
  "rebase",
  "worktree list",
] as const;

const READ_ONLY_PRESET: ToolPolicyPreset = {
  toolPolicy: "read_only",
  description: "Read-only role coordinating or reviewing via orca CLI.",
  claude: {
    tools: ["Read", "Glob", "Grep", "Bash"],
    disallowedTools: ["Edit", "Write", "NotebookEdit"],
    permissionMode: "default",
    allow: ["Read", "Glob", "Grep", "Bash(orca *)"],
    deny: ["Edit", "Write", "NotebookEdit", ...CLAUDE_SECRET_READ_DENY],
  },
  agy: {
    tools: ["read_file", "find_by_name", "grep_search", "run_command"],
    allow: ["command(orca)"],
    deny: ["write_file(*)"],
    agentMode: "",
    toolPermission: "request-review",
  },
  codex: {
    sandbox: "read-only",
    askForApproval: "on-request",
  },
};

const VERIFIER_PRESET: ToolPolicyPreset = {
  toolPolicy: "verifier",
  description: "Independent verifier authoring acceptance tests and judging evidence.",
  claude: {
    tools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash"],
    disallowedTools: ["NotebookEdit"],
    permissionMode: "default",
    allow: [
      "Read",
      "Glob",
      "Grep",
      "Edit",
      "Write",
      "Bash(orca *)",
      "Bash(pnpm test*)",
      "Bash(pnpm run test*)",
    ],
    deny: ["Bash(git push*)", ...CLAUDE_SECRET_READ_DENY],
  },
  agy: {
    tools: [
      "read_file",
      "find_by_name",
      "grep_search",
      "write_file",
      "edit_file",
      "run_command",
    ],
    allow: [
      "write_file(*)",
      "command(orca)",
      "command(regex:pnpm test[\\w:.-]*)",
      "command(regex:pnpm run test[\\w:.-]*)",
    ],
    deny: ["command(regex:git push.*)"],
    agentMode: "",
    toolPermission: "request-review",
  },
  codex: {
    sandbox: "workspace-write",
    askForApproval: "on-request",
  },
};

const WORKER_PRESET: ToolPolicyPreset = {
  toolPolicy: "worker",
  description: "Worker implementing scoped changes inside its own repository copy.",
  claude: {
    tools: ["Read", "Glob", "Grep", "Edit", "Write", "Bash"],
    disallowedTools: [],
    permissionMode: "acceptEdits",
    allow: [
      "Read",
      "Glob",
      "Grep",
      "Edit",
      "Write",
      "Bash(orca *)",
      "Bash(git *)",
      "Bash(pnpm *)",
    ],
    deny: ["Bash(git push --force*)", ...CLAUDE_SECRET_READ_DENY],
  },
  agy: {
    tools: [
      "read_file",
      "find_by_name",
      "grep_search",
      "write_file",
      "edit_file",
      "run_command",
    ],
    allow: [
      "command(orca)",
      "command(pnpm)",
      ...AGY_WORKER_GIT_SUBCOMMANDS.map((subcommand) => `command(git ${subcommand})`),
    ],
    // 按词写 `git push --force` 会漏掉 `--force-with-lease`，所以用正则。
    deny: ["command(regex:git push --force.*)"],
    agentMode: "accept-edits",
    toolPermission: "request-review",
  },
  codex: {
    sandbox: "danger-full-access",
    askForApproval: "never",
  },
};

export const TOOL_POLICY_PRESETS: Readonly<Record<ToolPolicy, ToolPolicyPreset>> = {
  read_only: READ_ONLY_PRESET,
  verifier: VERIFIER_PRESET,
  worker: WORKER_PRESET,
};

export function getToolPolicyPreset(toolPolicy: ToolPolicy): ToolPolicyPreset {
  return TOOL_POLICY_PRESETS[toolPolicy];
}

function escapeAgyRegexLiteral(text: string): string {
  return text.replaceAll(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
}

/** agy 免问放开的分支名：首字符为字母或数字，后续只许字母、数字与 `. _ / + - @ = , % #`。 */
const AGY_ALLOWED_ROLE_BRANCH_RE = /^[\p{L}\p{N}][\p{L}\p{N}._/+@=,%#-]*$/u;

function buildGuardedAgyWorkerPolicy(
  base: AgyRolePermissionPolicy,
  roleBranch: string | undefined,
): AgyRolePermissionPolicy {
  if (roleBranch === undefined || !AGY_ALLOWED_ROLE_BRANCH_RE.test(roleBranch)) {
    return base;
  }
  const escapedBranch = escapeAgyRegexLiteral(roleBranch);
  const allowedPushSentences = [
    `git push origin ${escapedBranch}`,
    `git push -u origin ${escapedBranch}`,
    `git push --force-with-lease origin ${escapedBranch}`,
  ];
  return {
    ...base,
    allow: [
      ...base.allow,
      ...allowedPushSentences.map((sentence) => `command(regex:${sentence})`),
    ],
    ask: allowedPushSentences.map((sentence) => `command(regex:${sentence} .+)`),
    deny: base.deny.map((rule) =>
      rule === "command(regex:git push --force.*)"
        ? "command(git push --force)"
        : rule,
    ),
  };
}

export function resolveRoleToolPolicyPreset(params: {
  readonly toolPolicy: ToolPolicy;
  readonly rolePushGuard?: boolean;
  readonly roleBranch?: string;
}): ToolPolicyPreset {
  const base = getToolPolicyPreset(params.toolPolicy);
  if (params.toolPolicy !== "worker" || params.rolePushGuard !== true) {
    return base;
  }
  const claude: ClaudeRolePermissionPolicy = {
    ...base.claude,
    deny: base.claude.deny.map((rule) =>
      rule === "Bash(git push --force*)" ? "Bash(git push --force *)" : rule,
    ),
  };
  return {
    ...base,
    claude,
    agy: buildGuardedAgyWorkerPolicy(base.agy, params.roleBranch),
  };
}
