// 在要起角色的那台电脑上问齐带沙箱起审查要的东西（#1505）：用哪个号的设置目录、查不查得过、仓库在哪、远端是谁。
import { posix } from "node:path";
import { normalizeGitRemoteUrl, type AccountBindingEntry, type CommandSandboxRefusal } from "@orca-board/contract";
import { SECRET_LOCATIONS } from "@orca-board/host-runtime";
import { checkCommandSandbox } from "./precheck.ts";

interface PlanInput {
  /** 在那台电脑上跑一个程序。超时的 `code` 是 null。 */
  readonly exec: (argv: readonly string[]) => Promise<{ readonly code: number | null; readonly stdout: string }>;
  readonly adapter: string;
  readonly cwd: string | undefined;
  /** 这次起角色套的账号绑定；没绑是 null。 */
  readonly account: Pick<AccountBindingEntry, "adapter" | "accountRef"> | null;
}

/** 按主目录写得出路径的每一处；只按文件名认的写不成 `credentials.files` 的一条。 */
const CREDENTIAL_FILES: readonly string[] = SECRET_LOCATIONS.flatMap((location) =>
  location.kind === "file_name" ? [] : [`~/${location.path}`]);

async function askLine({ exec }: PlanInput, argv: readonly string[]): Promise<string | null> {
  const { code, stdout } = await exec(argv);
  const lines = stdout.split("\n").filter((line) => line !== "");
  return code === 0 && lines.length === 1 ? (lines[0] ?? null) : null;
}

/** Claude 这次读哪个设置目录；认不出回 null，按设置读不了办。 */
async function findClaudeConfigDir(input: PlanInput): Promise<string | null> {
  const { account } = input;
  const adapter = account?.adapter ?? "default";
  if (adapter === "default") {
    const set = await askLine(input, ["printenv", "CLAUDE_CONFIG_DIR"]);
    if (set !== null) return set;
  }
  const home = await askLine(input, ["printenv", "HOME"]);
  if (home === null) return null;
  if (adapter === "default") return posix.join(home, ".claude");
  const slot = account?.accountRef;
  if (adapter !== "cswap" || slot === undefined || !/^\d+$/u.test(slot)) return null;
  return askLine(input, ["find", posix.join(home, ".claude-swap-backup/sessions"), "-maxdepth", "1", "-name", `${slot}-*`]);
}

async function readTextFile({ exec }: PlanInput, path: string): Promise<string | null> {
  if ((await exec(["test", "-e", path])).code === 1) return null;
  const read = await exec(["cat", path]);
  if (read.code !== 0) throw new Error("A settings file exists but could not be read");
  return read.stdout;
}

/** 远端的主机名，不带端口；本机路径和认不出的写法没有。 */
async function remoteHosts({ exec }: PlanInput, cwd: string): Promise<readonly string[]> {
  const { code, stdout } = await exec(["git", "-C", cwd, "remote", "-v"]);
  if (code !== 0) return [];
  const hosts = stdout.split("\n").flatMap((line) => {
    const url = line.split(/\s+/u)[1];
    const host = url === undefined ? undefined : normalizeGitRemoteUrl(url)?.split("/")[0]?.replace(/:\d+$/u, "");
    return host === undefined ? [] : [host];
  });
  return [...new Set(hosts)];
}

export async function planCommandSandbox(input: PlanInput): Promise<
  | { readonly ok: false; readonly reason: CommandSandboxRefusal }
  | {
      readonly ok: true;
      readonly places: {
        readonly cwd: string; readonly gitCommonDir: string;
        readonly remoteHosts: readonly string[]; readonly credentialFiles: readonly string[];
      };
    }
> {
  const { exec, adapter, cwd } = input;
  const configDir = adapter === "builtin:claude_code" ? await findClaudeConfigDir(input) : null;
  const checked = await checkCommandSandbox({
    exec, adapter, cwd,
    claudeConfigDir: configDir ?? "",
    // 前几样照样按顺序查；走到读设置这一步才算没查成。
    readTextFile: (path) => configDir === null
      ? Promise.reject(new Error("The Claude settings directory is unknown"))
      : readTextFile(input, path),
  });
  if (!checked.ok) return checked;
  if (cwd === undefined) return { ok: false, reason: "no_working_directory" };
  const common = await askLine(input, ["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return {
    ok: true,
    places: { cwd, gitCommonDir: common ?? cwd, remoteHosts: await remoteHosts(input, cwd), credentialFiles: CREDENTIAL_FILES },
  };
}
