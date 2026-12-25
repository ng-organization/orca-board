import type {
  AiProgramAdapter,
  AiProgramEntry,
  AiProgramStatusReporting,
  RoleEntry,
  RoleId,
  ToolPolicy,
} from "@orca-board/contract";

export type RoleEffortLevel = "low" | "medium" | "high" | "max";

export interface ClaudeRolePermissionPolicy {
  readonly tools: readonly string[];
  readonly disallowedTools: readonly string[];
  readonly permissionMode: "default" | "acceptEdits" | "plan";
  readonly allow: readonly string[];
  readonly deny: readonly string[];
}

export interface AgyRolePermissionPolicy {
  readonly tools: readonly string[];
  readonly allow: readonly string[];
  readonly deny: readonly string[];
  /** 空串是 `default` 模式。 */
  readonly agentMode: "" | "accept-edits" | "auto" | "plan";
  /** 没有 `auto`：那是 `agentMode` 的值，写在这里 `agy` 拒绝启动。 */
  readonly toolPermission: "request-review" | "proceed-in-sandbox" | "always-proceed" | "strict";
  /** 在默认模式下只放行工作目录内的写文件（验收角色用）。 */
  readonly allowWorkspaceWrite: boolean;
  /** 是否允许工作目录以外的访问；统一明写成 `false`，不跟个人设置走。 */
  readonly allowNonWorkspaceAccess: boolean;
}

export interface CodexRolePermissionPolicy {
  readonly sandbox: "read-only" | "workspace-write" | "danger-full-access";
  readonly askForApproval: "on-request" | "never";
}

export interface ToolPolicyPreset {
  readonly toolPolicy: ToolPolicy;
  readonly description: string;
  readonly claude: ClaudeRolePermissionPolicy;
  readonly agy: AgyRolePermissionPolicy;
  readonly codex: CodexRolePermissionPolicy;
}

export interface RoleCharterBundle {
  readonly commonRules: string;
  readonly roleCharter: string;
}

export interface RenderedRoleFile {
  readonly relativePath: string;
  readonly content: string;
  readonly mode: number;
}

/** What the command sandbox of one launch is built from, all as seen on the machine it runs on. */
export interface CommandSandboxPlaces {
  readonly cwd: string;
  /** The repository's shared `.git`; in a worktree it is not under `cwd`. */
  readonly gitCommonDir: string;
  readonly outputDirPath: string;
  readonly remoteHosts: readonly string[];
  readonly credentialFiles: readonly string[];
  /** Secrets by file name that leave some names readable; `credentialFiles` cannot carry exceptions. */
  readonly exceptedSecrets?: { readonly denyRead: readonly string[]; readonly allowRead: readonly string[] };
}

export interface RenderRoleAssetsInput {
  readonly role: RoleEntry;
  readonly program: AiProgramEntry;
  readonly effort?: RoleEffortLevel;
  readonly roleDirPath: string;
  readonly settingsFilePath: string;
  readonly cwd: string;
  readonly logFilePath?: string;
  readonly charter?: Partial<RoleCharterBundle>;
  readonly claudeHooks?: Readonly<Record<string, unknown>>;
  /** Claude Code only: start with the command sandbox. Absent leaves the settings and charter as they are. */
  readonly commandSandbox?: CommandSandboxPlaces;
}

export interface RenderedRoleLaunchAssets {
  readonly roleId: RoleId;
  readonly programId: string;
  readonly adapter: AiProgramAdapter;
  readonly statusReporting: AiProgramStatusReporting;
  readonly agentName: string;
  readonly command: readonly string[];
  readonly files: readonly RenderedRoleFile[];
  readonly settingsJson: string;
  readonly cliArgs: readonly string[];
  readonly providerEnv: Readonly<Record<string, string>>;
}
