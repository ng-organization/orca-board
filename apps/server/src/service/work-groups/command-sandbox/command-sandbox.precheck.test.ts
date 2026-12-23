// 验收测试：带沙箱起审查之前查的六样（标准 3，和标准 5 里「真关一次」怎么判）。只在内存里跑，电脑是假的。
// 假电脑一次 exec 只认一个程序，不认拼起来的 shell：uname / sw_vers、claude --version、git、ls / find、cat / test、
// mktemp / mkdir / touch / rm、sandbox-exec。别的一律报错，免得没查成当成查过。
import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { checkCommandSandbox } from "./precheck.ts";

interface ExecResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

interface FakeMac {
  readonly os?: string;
  readonly version?: Partial<ExecResult>;
  readonly files?: Readonly<Record<string, string>>;
  /** 这一份在，但读不了。 */
  readonly unreadable?: string;
  readonly probe?: Partial<ExecResult>;
  readonly probeWrites?: boolean;
  readonly adapter?: string;
  readonly cwd?: string | undefined;
}

const HOME = "/home/someone";
const CONFIG_DIR = "/home/someone/.claude-accounts/two";
const MAIN_CHECKOUT = "/workspace/repo";
const CWD = "/workspace/repo-wt/review-7";
const MANAGED_DIR = "/Library/Application Support/ClaudeCode";
const USER = `${CONFIG_DIR}/settings.json`;
const PROJECT = `${CWD}/.claude/settings.json`;
const LOCAL = `${CWD}/.claude/settings.local.json`;
// 在 git 工作树里起，Claude 读的「项目本机」那份在主检出的根目录（官方说明写明，2.1.356 真跑核过），审查正是这么起的。
const MAIN_LOCAL = `${MAIN_CHECKOUT}/.claude/settings.local.json`;
const MANAGED = `${MANAGED_DIR}/managed-settings.json`;
const MANAGED_PART = `${MANAGED_DIR}/managed-settings.d/20-security.json`;

/** 审查的工作目录是一个工作树：git 命令问得出主检出，直接读 .git 文件也找得到。 */
const WORKTREE_FILES: Readonly<Record<string, string>> = {
  [`${CWD}/.git`]: `gitdir: ${MAIN_CHECKOUT}/.git/worktrees/review-7\n`,
  [`${MAIN_CHECKOUT}/.git/worktrees/review-7/commondir`]: "../..\n",
  [`${MAIN_CHECKOUT}/.git/HEAD`]: "ref: refs/heads/main\n",
};

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "", timedOut: false });
const failed = (stderr: string): ExecResult => ({ code: 1, stdout: "", stderr, timedOut: false });

const GIT_ANSWERS: Readonly<Record<string, string>> = {
  "--git-common-dir": `${MAIN_CHECKOUT}/.git`,
  "--git-dir": `${MAIN_CHECKOUT}/.git/worktrees/review-7`,
  "--show-toplevel": CWD,
};

function runGit(argv: readonly string[]): ExecResult {
  if (argv.includes("worktree")) return ok(`worktree ${MAIN_CHECKOUT}\nHEAD 0000\n\nworktree ${CWD}\nHEAD 0000\n`);
  const lines = argv.flatMap((arg) => GIT_ANSWERS[arg] ?? []);
  if (lines.length === 0) throw new Error(`假电脑不认得这条 git：${argv.join(" ")}`);
  return ok(`${lines.join("\n")}\n`);
}

/** 目录里（含下一层）的文件；ls 只回名字，find 回全路径。 */
function listDir(program: string, argv: readonly string[], files: ReadonlyMap<string, string>): ExecResult {
  const dir = argv.slice(1).find((arg) => arg.startsWith("/"))?.replace(/\/$/u, "") ?? "";
  const under = [...files.keys()].filter((path) => path.startsWith(`${dir}/`));
  if (under.length === 0) return failed(`${program}: ${dir}: No such file or directory`);
  const names = under.map((path) => path.slice(dir.length + 1).split("/")[0] ?? "");
  return ok(`${(program === "ls" ? [...new Set(names)] : under).join("\n")}\n`);
}

/** sandbox-exec 里那条命令要写的文件：去掉规则和程序自己，剩下的最后一个绝对路径。 */
function probeTarget(argv: readonly string[]): string {
  const paths = argv.slice(3).join(" ").match(/\/[^\s"'()<>;|&]+/gu) ?? [];
  const target = paths.filter((path) => !/^\/(?:usr\/)?s?bin\//u.test(path) && path !== "/dev/null").at(-1);
  if (target === undefined) throw new Error(`看不出真关一次要写哪个文件：${argv.join(" ")}`);
  return target;
}

function createFakeMac(mac: FakeMac) {
  const files = new Map(Object.entries({ ...WORKTREE_FILES, ...mac.files }));
  const programs: string[] = [];
  const reads: string[] = [];
  const readTextFile = async (path: string): Promise<string | null> => {
    reads.push(path);
    if (path === mac.unreadable) throw new Error("EACCES: permission denied");
    return Promise.resolve(files.get(path) ?? null);
  };
  const runFile = (program: string, argv: readonly string[]): ExecResult => {
    if (argv.includes("!")) throw new Error(`假电脑不认得反着问的 test：${argv.join(" ")}`);
    const path = argv.findLast((arg) => arg.startsWith("/") && arg !== argv[0]) ?? "";
    const exists = [...files.keys()].some((file) => file === path || file.startsWith(`${path}/`));
    switch (program) {
      case "cat":
        return exists ? ok(files.get(path)) : failed(`cat: ${path}: No such file or directory`);
      case "test":
        return exists ? ok() : failed("");
      case "mktemp":
        return ok(`${path.replace(/X+$/u, "Zz98Yy76")}\n`);
      case "touch":
        files.set(path, "");
        return ok();
      default:
        for (const file of files.keys()) if (program === "rm" && (file === path || file.startsWith(`${path}/`))) files.delete(file);
        return ok();
    }
  };
  const exec = async (argv: readonly string[]): Promise<ExecResult> => {
    const program = posix.basename(argv[0] ?? "");
    programs.push(program);
    switch (program) {
      case "uname":
        return Promise.resolve(ok(`${mac.os ?? "Darwin"}\n`));
      case "sw_vers":
        return Promise.resolve(mac.os === undefined ? ok("macOS\n") : { ...failed("sw_vers: command not found"), code: 127 });
      case "claude":
        return Promise.resolve({ ...ok("2.1.356 (Claude Code)\n"), ...mac.version });
      case "git":
        return Promise.resolve(runGit(argv));
      case "ls":
      case "find":
        return Promise.resolve(listDir(program, argv, files));
      case "sandbox-exec": {
        if (mac.probeWrites === true) files.set(probeTarget(argv), "");
        return Promise.resolve({ ...failed("touch: x: Operation not permitted"), ...mac.probe });
      }
      case "cat": case "test": case "mktemp": case "mkdir": case "touch": case "rm":
        return Promise.resolve(runFile(program, argv));
      default:
        throw new Error(`假电脑不认得这个程序：${argv.join(" ")}`);
    }
  };
  return { exec, readTextFile, programs, reads };
}

async function check(mac: FakeMac = {}) {
  const run: unknown = checkCommandSandbox;
  if (typeof run !== "function") throw new Error("没有导出 checkCommandSandbox");
  const { exec, readTextFile, programs, reads } = createFakeMac(mac);
  const result: unknown = await Reflect.apply(run, undefined, [{
    exec, readTextFile, adapter: mac.adapter ?? "builtin:claude_code", cwd: "cwd" in mac ? mac.cwd : CWD,
    claudeConfigDir: CONFIG_DIR, homeDir: HOME,
  }]);
  return { result, programs, reads };
}

const refused = (reason: string) => ({ ok: false, reason });
const json = (value: unknown): string => JSON.stringify(value);

const guard = (matcher?: string, event = "PreToolUse") =>
  ({ hooks: { [event]: [{ ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: "command", command: "./guard.sh" }] }] } });
const EXCLUDED = { sandbox: { excludedCommands: ["docker *"] } };
const PROXY = { sandbox: { network: { httpProxyPort: 8080 } } };

const PLUGIN = "guard@team-tools";
const PLUGIN_DIR = `${CONFIG_DIR}/plugins/cache/team-tools/guard/1.0.0`;
const turnPlugin = (on: boolean) => ({ enabledPlugins: { [PLUGIN]: on } });
/** 装插件以后留下的样子，照 2.1.356 真装一个量的。 */
const pluginFiles = (inside: Readonly<Record<string, unknown>>): Record<string, string> => ({
  [`${CONFIG_DIR}/plugins/installed_plugins.json`]: json({
    version: 2, plugins: { [PLUGIN]: [{ scope: "user", installPath: PLUGIN_DIR, version: "1.0.0" }] },
  }),
  [`${PLUGIN_DIR}/.claude-plugin/plugin.json`]: json({ name: "guard", version: "1.0.0" }),
  ...Object.fromEntries(Object.entries(inside).map(([path, value]) => [`${PLUGIN_DIR}/${path}`, json(value)])),
});
const HOOKS_FILE = { "hooks/hooks.json": guard("Bash") };

it("标准 3：六样都过，回 ok", async () => {
  expect((await check()).result).toEqual({ ok: true });
});

describe("标准 3：头一样不过就停，后面的一条都不跑", () => {
  const SYSTEM = ["uname", "sw_vers"];
  it.each<[string, string, FakeMac, readonly string[], boolean]>([
    ["起成 agy", "not_claude", { adapter: "builtin:agy" }, [], false],
    ["起成 codex", "not_claude", { adapter: "builtin:codex" }, [], false],
    ["起成自己配的程序", "not_claude", { adapter: "custom" }, [], false],
    ["没给工作目录", "no_working_directory", { cwd: undefined }, [], false],
    ["Linux", "not_macos", { os: "Linux" }, SYSTEM, false],
    ["版本低", "claude_too_old", { version: { stdout: "2.1.340 (Claude Code)\n" } }, [...SYSTEM, "claude"], false],
    ["版本读不出来", "claude_version_unknown", { version: { stdout: "" } }, [...SYSTEM, "claude"], false],
    ["设置有代理口", "user_proxy_port", { files: { [USER]: json(PROXY) } }, [...SYSTEM, "claude", "git", "ls", "find", "cat", "test"], true],
  ])("%s：%s", async (name, reason, mac, mayRun, mayRead) => {
    const { result, programs, reads } = await check(mac);
    expect(result, name).toEqual(refused(reason));
    expect(programs.filter((program) => !mayRun.includes(program))).toEqual([]);
    expect(reads.length > 0).toBe(mayRead);
  });
});

describe("标准 3：版本不低于 2.1.341", () => {
  it.each<[string, Partial<ExecResult>, unknown]>([
    ["正好", { stdout: "2.1.341 (Claude Code)\n" }, { ok: true }],
    ["末位高，按数比不按字比", { stdout: "2.1.1000 (Claude Code)\n" }, { ok: true }],
    ["中间位高", { stdout: "2.2.0 (Claude Code)\n" }, { ok: true }],
    ["头一位高", { stdout: "3.0.0 (Claude Code)\n" }, { ok: true }],
    ["末位低，按数比不按字比", { stdout: "2.1.99 (Claude Code)\n" }, refused("claude_too_old")],
    ["中间位低", { stdout: "2.0.999 (Claude Code)\n" }, refused("claude_too_old")],
    ["头一位低", { stdout: "1.9.999 (Claude Code)\n" }, refused("claude_too_old")],
    ["输出里没有版本号", { stdout: "Claude Code\n" }, refused("claude_version_unknown")],
    ["没装", { code: 127, stdout: "", stderr: "claude: command not found" }, refused("claude_version_unknown")],
    ["超时", { code: null, stdout: "", timedOut: true }, refused("claude_version_unknown")],
  ])("%s", async (name, version, expected) => {
    expect((await check({ version })).result, name).toEqual(expected);
  });
});

describe("标准 3：使用者的几份设置", () => {
  it.each([
    ["使用者的", USER],
    ["项目的", PROJECT],
    ["项目本机的", LOCAL],
    ["工作树对应的主检出里，项目本机的", MAIN_LOCAL],
    ["统一管理的", MANAGED],
    ["统一管理的拆开放的", MANAGED_PART],
  ])("%s那份看了：冲突、代理口、坏 JSON、读不了都认得出", async (name, path) => {
    const only = async (text: string) => (await check({ files: { [path]: text } })).result;
    expect(await only(json({ ...guard("Bash"), ...EXCLUDED }))).toEqual(refused("user_settings_conflict"));
    expect(await only(json(PROXY)), name).toEqual(refused("user_proxy_port"));
    expect(await only('{ "sandbox": ')).toEqual(refused("user_settings_unreadable"));
    expect((await check({ files: { [path]: "{}" }, unreadable: path })).result).toEqual(refused("user_settings_unreadable"));
  });

  it.each<[string, Readonly<Record<string, unknown>>, unknown]>([
    ["钩子在使用者的、排除在项目的", { [USER]: guard("Bash"), [PROJECT]: EXCLUDED }, refused("user_settings_conflict")],
    ["排除在使用者的、钩子在统一管理的", { [USER]: EXCLUDED, [MANAGED]: guard("Bash") }, refused("user_settings_conflict")],
    ["只有钩子", { [USER]: guard("Bash") }, { ok: true }],
    ["只有排除", { [USER]: EXCLUDED }, { ok: true }],
    ["有钩子，排除是空的", { [USER]: { ...guard("Bash"), sandbox: { excludedCommands: [] } } }, { ok: true }],
    ["钩子不在 PreToolUse 上", { [USER]: { ...guard("Bash", "PostToolUse"), ...EXCLUDED } }, { ok: true }],
    ["另一种代理口", { [USER]: { sandbox: { network: { socksProxyPort: 1080 } } } }, refused("user_proxy_port")],
    ["冲突的是默认设置目录，这次用的号不读它", { [`${HOME}/.claude/settings.json`]: { ...guard("Bash"), ...EXCLUDED } }, { ok: true }],
  ])("%s", async (name, settings, expected) => {
    const files = Object.fromEntries(Object.entries(settings).map(([path, value]) => [path, json(value)]));
    expect((await check({ files })).result, name).toEqual(expected);
  });

  // 官方说明：只有字母、数字、_、-、空格、逗号、竖线的按名字逐个比，别的当正则、不锚定。
  it.each<[string | undefined, boolean]>([
    [undefined, true], ["", true], ["*", true], ["Bash", true], ["Bash|Edit", true], ["Edit, Bash", true],
    ["^Bash$", true], ["Ba.*", true], ["^(Bash|Write)$", true],
    ["Edit|Write", false], ["BashOutput", false], ["^Edit$", false], ["mcp__.*", false],
  ])("matcher 写成 %j：管不管 Bash → %j", async (matcher, managesBash) => {
    const { result } = await check({ files: { [USER]: json({ ...guard(matcher), ...EXCLUDED }) } });
    expect(result).toEqual(managesBash ? refused("user_settings_conflict") : { ok: true });
  });

  it.each<[string, Readonly<Record<string, unknown>>, Readonly<Record<string, unknown>>, unknown]>([
    ["开着，钩子在 hooks/hooks.json", HOOKS_FILE, { [USER]: turnPlugin(true) }, refused("user_settings_conflict")],
    ["开着，钩子写在 plugin.json 里", { ".claude-plugin/plugin.json": { name: "guard", ...guard("Bash") } }, { [USER]: turnPlugin(true) }, refused("user_settings_conflict")],
    ["项目的那份打开的", HOOKS_FILE, { [PROJECT]: turnPlugin(true) }, refused("user_settings_conflict")],
    ["开着，钩子不管 Bash", { "hooks/hooks.json": guard("Edit") }, { [USER]: turnPlugin(true) }, { ok: true }],
    ["关着", HOOKS_FILE, { [USER]: turnPlugin(false) }, { ok: true }],
    ["装了没开", HOOKS_FILE, {}, { ok: true }],
    ["使用者的开着，项目本机的关掉了", HOOKS_FILE, { [USER]: turnPlugin(true), [LOCAL]: turnPlugin(false) }, { ok: true }],
  ])("插件带的钩子：%s", async (name, inside, settings, expected) => {
    const files = {
      ...pluginFiles(inside), [MANAGED]: json(EXCLUDED),
      ...Object.fromEntries(Object.entries(settings).map(([path, value]) => [path, json(value)])),
    };
    expect((await check({ files })).result, name).toEqual(expected);
  });
});

describe("标准 3、5：真关一次，退出码 1 而且没写进去才算过", () => {
  it.each<[string, FakeMac]>([
    ["退出码 1，文件却写进去了", { probeWrites: true }],
    ["外面已经套了一层沙箱，退出码 71", { probe: { code: 71, stderr: "sandbox_apply: Operation not permitted" } }],
    ["没关住，退出码 0", { probe: { code: 0, stderr: "" }, probeWrites: true }],
    ["退出码 0，文件没写进去", { probe: { code: 0, stderr: "" } }],
    ["没有 sandbox-exec", { probe: { code: 127, stderr: "command not found" } }],
    ["超时", { probe: { code: null, stderr: "", timedOut: true } }],
  ])("%s：不过", async (name, mac) => {
    const { result, programs } = await check(mac);
    expect(result, name).toEqual(refused("sandbox_exec_failed"));
    expect(programs).toContain("sandbox-exec");
  });
});
