// 带沙箱起的 Claude，`--settings` 里多出来的那几段，和章程多出来的那一段（#1505）。
// 设置项的名字照官方说明：https://code.claude.com/docs/en/settings-reference#sandbox-settings
// Claude 会把使用者的几份设置跟这一份合起来：单个的值这一份压得过，清单只会越合越长。
// 所以要紧的都写成「不许」；说明里默认就是关的也明写关，不然使用者开过的会留着。

const GITHUB_DOMAINS = ["github.com", "*.github.com"];

/** 说明里「默认藏的」那张表。使用者能关掉默认那批、能放开其中一处，逐条写成 deny 他才压不过。 */
const DEFAULT_HIDDEN_CREDENTIALS = [
  "~/.ssh",
  "~/.aws",
  "~/.config/gcloud",
  "~/.azure",
  "~/.okta",
  "~/.vault-token",
  "~/.terraform.d/credentials.tfrc.json",
  "~/.terraformrc",
  "~/.gnupg",
  "~/.claude/.credentials.json",
];

export function buildClaudeCommandSandboxSettings(input: {
  readonly cwd: string;
  /** 仓库公用的 `.git`；在工作树里起的，它不在 `cwd` 下面。 */
  readonly gitCommonDir: string;
  readonly roleDirPath: string;
  readonly outputDirPath: string;
  readonly remoteHosts: readonly string[];
  readonly credentialFiles: readonly string[];
  readonly exceptedSecrets?: { readonly denyRead: readonly string[]; readonly allowRead: readonly string[] };
}): { readonly sandbox: Readonly<Record<string, unknown>>; readonly env: Readonly<Record<string, string>> } {
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: false,
      excludedCommands: ["orca *"],
      allowUnsandboxedCommands: true,
      allowAppleEvents: false,
      network: {
        strictAllowlist: true,
        deniedDomains: [...new Set([...GITHUB_DOMAINS, ...input.remoteHosts])],
        allowLocalBinding: false,
        allowAllUnixSockets: false,
      },
      filesystem: {
        disabled: false,
        denyWrite: [input.cwd, input.gitCommonDir, input.roleDirPath],
        allowWrite: [input.outputDirPath],
        ...input.exceptedSecrets,
      },
      credentials: {
        preset: "standard",
        files: [...new Set([...DEFAULT_HIDDEN_CREDENTIALS, ...input.credentialFiles])].map((path) => ({ path, mode: "deny" })),
      },
    },
    env: { CLAUDE_CODE_TMPDIR: input.outputDirPath },
  };
}

export const COMMAND_SANDBOX_CHARTER = [
  "# Command Sandbox",
  "- Shell commands run in a sandbox that cannot reach GitHub or the local Orca service, and cannot write to the repository.",
  "- Run each command that contacts GitHub (such as `gh pr view`) as its own command, with at most a pipe into filters such as `head`, `grep` or `jq`; do not mix it with loops, variables or other commands.",
  "- Write temporary files only under `$TMPDIR`, and always give `mktemp` a template: `mktemp -d \"$TMPDIR/work.XXXXXX\"`.",
].join("\n");
