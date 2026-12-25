// 在要起角色的那台电脑上问齐带沙箱起审查要的东西（#1505）：用哪个号的设置目录、查不查得过、仓库在哪、远端是谁。
import { posix } from "node:path";
import { normalizeGitRemoteUrl, type AccountBindingEntry, type CommandSandboxRefusal } from "@orca-board/contract";
import { SECRET_LOCATIONS } from "@orca-board/host-runtime";
import { checkCommandSandbox, isOutsideGit } from "./precheck.ts";

interface PlanInput {
  /** 在那台电脑上跑一个程序。超时的 `code` 是 null。 */
  readonly exec: (argv: readonly string[]) => Promise<{ readonly code: number | null; readonly stdout: string }>;
  readonly adapter: string;
  readonly cwd: string | undefined;
  /** 这次起角色套的账号绑定；没绑是 null。 */
  readonly account: Pick<AccountBindingEntry, "adapter" | "accountRef"> | null;
}

type FileName = Extract<(typeof SECRET_LOCATIONS)[number], { kind: "file_name" }>;
/** 任何目录里的这个名字。沙箱认通配，比对不分大小写（2.1.357 真跑核过）。 */
const anywhere = (name: string): string => `/**/${name}`;
const pattern = ({ name, match }: FileName): string => anywhere(match === "prefix" ? `${name}*` : name);

const isOwnNameExcepted = ({ name, except }: FileName): boolean =>
  except.some((item) => item.toLowerCase() === name.toLowerCase());

/**
 * 写进 `credentials.files`：使用者自己放开过也压不过。
 * 带例外的前缀通配写不进这里（它没法留例外），只要本名不在例外里，精确的本名照写进来。
 */
const CREDENTIAL_FILES: readonly string[] = SECRET_LOCATIONS.flatMap((location) => {
  if (location.kind !== "file_name") return [`~/${location.path}`];
  if (location.except.length === 0) return [pattern(location)];
  return location.match === "prefix" && !isOwnNameExcepted(location) ? [anywhere(location.name)] : [];
});
/** 带例外的通配：走 `filesystem.denyRead`，例外的几个名字再放开。 */
const EXCEPTED = SECRET_LOCATIONS.flatMap((location) => (location.kind === "file_name" && location.except.length > 0 ? [location] : []));
const EXCEPTED_SECRETS = {
  denyRead: EXCEPTED.map((location) => pattern(location)),
  allowRead: EXCEPTED.flatMap((location) => location.except.map((name) => anywhere(name))),
};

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
    const { code, stdout } = await input.exec(["printenv", "CLAUDE_CONFIG_DIR"]);
    // 退出码 1 才是没设；没问成的不能当没设。
    if (code !== 1) return code === 0 && stdout.trim() !== "" ? stdout.trim() : null;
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

/** 远端的主机名，不带端口；本机路径和认不出的写法没有。问不到回 null。 */
async function remoteHosts({ exec }: PlanInput, cwd: string): Promise<readonly string[] | null> {
  const { code, stdout } = await exec(["git", "-C", cwd, "remote", "-v"]);
  if (code !== 0) return null;
  const hosts = stdout.split("\n").flatMap((line) => {
    const url = line.split(/\s+/u)[1];
    const host = url === undefined ? undefined : normalizeGitRemoteUrl(url)?.split("/")[0]?.replace(/:\d+$/u, "");
    return host === undefined ? [] : [host];
  });
  return [...new Set(hosts)];
}

/** 公用 `.git` 和远端。少问到一样就少一条「不许」，所以回 null；只有确认不是 git 仓库才许没有。 */
async function repository(input: PlanInput, cwd: string): Promise<{ readonly gitCommonDir: string; readonly remoteHosts: readonly string[] } | null> {
  const argv = ["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"];
  const { code, stdout } = await input.exec(argv);
  if (code === 128) return await isOutsideGit(input.exec, cwd) ? { gitCommonDir: cwd, remoteHosts: [] } : null;
  const gitCommonDir = stdout.trim();
  if (code !== 0 || gitCommonDir === "") return null;
  const hosts = await remoteHosts(input, cwd);
  return hosts === null ? null : { gitCommonDir, remoteHosts: hosts };
}

export async function planCommandSandbox(input: PlanInput): Promise<
  | { readonly ok: false; readonly reason: CommandSandboxRefusal }
  | {
      readonly ok: true;
      readonly places: {
        readonly cwd: string; readonly gitCommonDir: string;
        readonly remoteHosts: readonly string[]; readonly credentialFiles: readonly string[];
        readonly exceptedSecrets: typeof EXCEPTED_SECRETS;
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
  const repo = await repository(input, cwd);
  if (repo === null) return { ok: false, reason: "check_failed" };
  return { ok: true, places: { cwd, ...repo, credentialFiles: CREDENTIAL_FILES, exceptedSecrets: EXCEPTED_SECRETS } };
}
