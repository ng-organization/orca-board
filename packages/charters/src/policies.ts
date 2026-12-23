import type { ToolPolicy } from "@orca-board/contract";
import { CLAUDE_SECRET_READ_DENY } from "./claude-read-deny.ts";
import type { ToolPolicyPreset } from "./types.ts";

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
    allow: ["command(orca *)"],
    deny: ["write_file", "edit_file"],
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
      "write_file",
      "edit_file",
      "command(orca *)",
      "command(pnpm test*)",
      "command(pnpm run test*)",
    ],
    deny: ["command(git push*)"],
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
    allow: ["command(orca *)", "command(git *)", "command(pnpm *)"],
    deny: ["command(git push --force*)"],
    agentMode: "",
    toolPermission: "auto",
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
