// 「开工前工作目录必须在最新主干上」的验收夹具：真后台 + #855 假 herdr-core，machine.exec 里的 git 在临时仓库上真跑。
//
// 仓库底子（createFreshnessTemplate，一个测试文件建一次，每条测试拷一份小目录）：
// - remote.git：本地 bare 远端，历史用一次 `git fast-import` 造好：
//     main        M0 → old → M2 → M3 → tip（旧主干 old 落后 BEHIND 个提交）
//     feat/stale  old → pretests（预写测试）→ work（实现）：落后 BEHIND 个，自己多出两个提交
//     feat/fresh  tip → 一个自己的提交：不落后
// - unfetched / fetched：两份克隆。前者克隆时远端主干还停在 old，之后远端才前进、本地没 fetch 过；后者已经 fetch 过。
// origin 的网址写成 ssh://git@example.com/…（接口只收这种网址），core.sshCommand 指到一个假 ssh，由它转给同目录的 remote.git，
// 不联网；这条配置只写在临时 HOME 的 .gitconfig 里。
// git 一律带 #1030 夹具的隔离环境，并用 resolveNonShimGitBinary 跳过本机防泄露替身：替身查一次 push 要十几秒，
// 而这里的 push 只会到临时目录里的裸仓库。
// 后台不走 #805 的 boot（它没给假 tailscale，会去问本机真的那个），由 bootFreshness 自己起，ORCA_TAILSCALE_BIN 指到临时目录里的假脚本；
// 每次起后台都核对假脚本的调用记录，没被叫到就红。
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { resolveNonShimGitBinary, updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { expect, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { startServer, type RunningServer } from "../index.ts";
import { SETTLE, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { createSpawnHarness, type SpawnHarness } from "./work-groups-855-test-fixture.ts";
import { isolatedGitEnv } from "./work-groups-supervisor-git-test-fixture.ts";

export const BEHIND = 3;
const ORIGIN_URL = "ssh://git@example.com/org/repo.git";
export const STALE_BRANCH = "feat/stale";
const FRESH_BRANCH = "feat/fresh";

/** 模型核对两个 AI 程序都能过（#855 假设备的 agy 列出两家厂商的模型），流程节点的 model_id_available 才走得下去。 */
const BASE_TOML = ["agy", "claude_code"]
  .map((id) => `[ai_programs.${id}]\nmodel_check_command = ["agy", "models", "--plain"]\n`).join("");

interface Commits {
  readonly old: string;
  readonly tip: string;
  readonly pretests: string;
  readonly fresh: string;
}

export interface FreshnessTemplate {
  readonly dir: string;
  readonly commits: Commits;
}

function gitEnv(home: string): NodeJS.ProcessEnv {
  const env = isolatedGitEnv();
  const realGitDir = dirname(resolveNonShimGitBinary("git", env));
  return { ...env, HOME: home, GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), PATH: [realGitDir, env["PATH"] ?? ""].join(delimiter) };
}

function runGit(env: NodeJS.ProcessEnv, cwd: string, args: readonly string[], input = ""): string {
  return execFileSync("git", args, { cwd, env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

const data = (text: string): string => `data ${String(Buffer.byteLength(text, "utf8"))}\n${text}\n`;

function commitBlock(ref: string, mark: number, from: number | null, file: string): string {
  return [
    `commit ${ref}\nmark :${String(mark)}\ncommitter orca-fixture <> ${String(1_767_000_000 + mark * 60)} +0000\n`,
    data(`chore: ${file}`), from === null ? "" : `from :${String(from)}\n`,
    `M 100644 inline ${file}\n`, data(`content of ${file}`),
  ].join("");
}

function historyStream(): string {
  const main = "refs/heads/main";
  return [
    commitBlock(main, 1, null, "README.md"), commitBlock(main, 2, 1, "src/base.txt"),
    commitBlock(main, 3, 2, "src/main-a.txt"), commitBlock(main, 4, 3, "src/main-b.txt"), commitBlock(main, 5, 4, "src/main-c.txt"),
    commitBlock(`refs/heads/${STALE_BRANCH}`, 6, 2, "tests/accept.test.txt"), commitBlock(`refs/heads/${STALE_BRANCH}`, 7, 6, "src/work.txt"),
    commitBlock(`refs/heads/${FRESH_BRANCH}`, 8, 5, "src/fresh.txt"),
    "done\n",
  ].join("");
}

/** 假 ssh（ssh.variant=simple，收到的是「主机 命令」）与只在临时 HOME 里生效的 git 配置。 */
function writeTransport(dir: string): string {
  const home = join(dir, "home");
  const script = join(dir, "fake-ssh.sh");
  mkdirSync(home, { recursive: true });
  writeFileSync(script, `#!/bin/sh\nexec "\${2%% *}" "$(dirname "$0")/remote.git"\n`, { encoding: "utf8", mode: 0o755 });
  writeFileSync(join(home, ".gitconfig"), `[core]\n\tsshCommand = ${script}\n[ssh]\n\tvariant = simple\n`, "utf8");
  return home;
}

export function createFreshnessTemplate(): FreshnessTemplate {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orca-freshness-")));
  const env = gitEnv(writeTransport(dir));
  const remote = join(dir, "remote.git");
  runGit(env, dir, ["init", "-q", "--bare", "--template=", "-b", "main", remote]);
  runGit(env, remote, ["config", "maintenance.auto", "false"]);
  runGit(env, remote, ["config", "gc.auto", "0"]);
  runGit(env, remote, ["config", "receive.autogc", "false"]);
  runGit(env, remote, ["fast-import", "--quiet"], historyStream());
  const shas = runGit(env, remote, ["rev-parse", "main~3", "main", `${STALE_BRANCH}~1`, FRESH_BRANCH]).split("\n");
  const [old = "", tip = "", pretests = "", fresh = ""] = shas;
  runGit(env, remote, ["update-ref", "--stdin"], `update refs/heads/main ${old}\ndelete refs/heads/${FRESH_BRANCH}\n`);
  runGit(env, dir, ["clone", "-q", "--template=", ORIGIN_URL, "unfetched"]);
  runGit(env, join(dir, "unfetched"), ["config", "maintenance.auto", "false"]);
  runGit(env, join(dir, "unfetched"), ["config", "gc.auto", "0"]);
  runGit(env, remote, ["update-ref", "--stdin"], `update refs/heads/main ${tip}\ncreate refs/heads/${FRESH_BRANCH} ${fresh}\n`);
  runGit(env, dir, ["clone", "-q", "--template=", ORIGIN_URL, "fetched"]);
  runGit(env, join(dir, "fetched"), ["config", "maintenance.auto", "false"]);
  runGit(env, join(dir, "fetched"), ["config", "gc.auto", "0"]);
  return { dir, commits: { old, tip, pretests, fresh } };
}

export function disposeFreshnessTemplate(template: FreshnessTemplate): void {
  rmSync(template.dir, { recursive: true, force: true });
}

const REAL_BINS = new Set(["test", "[", "ls", "stat", "realpath", "readlink", "mkdir", "mktemp", "rm", "rmdir", "sh", "bash", "env"]);

/** 一条测试自己的一套仓库；`landing` 是 terminal.run / machine.exec 不带 cwd 时落到的目录。 */
export class FreshnessWorld {
  readonly root: string;
  readonly commits: Commits;
  readonly repoPath: string;
  landing: string;
  /** 为 true 时，herdr-core 对带 fetch 的命令回「超时」。 */
  fetchTimesOut = false;
  private readonly env: NodeJS.ProcessEnv;
  private readonly template: FreshnessTemplate;
  private readonly source: "fetched" | "unfetched";

  constructor(template: FreshnessTemplate, root: string, options: WorldOptions) {
    mkdirSync(root);
    this.root = root;
    this.template = template;
    this.commits = template.commits;
    this.source = options.fetched === false ? "unfetched" : "fetched";
    this.env = gitEnv(writeTransport(root));
    cpSync(join(template.dir, "remote.git"), join(root, "remote.git"), { recursive: true });
    this.repoPath = join(root, options.repoName ?? "repo");
    if (options.cloned !== false) this.copyClone(this.repoPath);
    this.landing = join(root, "plain dir");
    mkdirSync(this.landing);
  }

  git(dir: string, ...args: readonly string[]): string {
    return runGit(this.env, dir, args);
  }

  remote(...args: readonly string[]): string {
    return this.git(join(this.root, "remote.git"), ...args);
  }

  path(name: string): string {
    return join(this.root, name);
  }

  /** 建一个现成的工作目录，新本地分支 `branch` 停在 `start`。 */
  checkout(name: string, branch: string, start: string): string {
    const dir = this.path(name);
    this.copyClone(dir);
    this.git(dir, "checkout", "-q", "--no-track", "-B", branch, start);
    return dir;
  }

  /** 默认分支改名成 trunk：远端 HEAD 指向 trunk，旧的 main 还留在 old，不再前进。 */
  renameDefaultToTrunk(): void {
    this.remote("update-ref", "refs/heads/trunk", this.commits.tip);
    this.remote("symbolic-ref", "HEAD", "refs/heads/trunk");
    this.remote("update-ref", "refs/heads/main", this.commits.old);
  }

  goOffline(): void {
    renameSync(this.path("remote.git"), this.path("remote-gone.git"));
  }

  /** `git worktree list` 与全部本地分支的提交号。 */
  snapshot(dir: string = this.repoPath): string {
    return `${this.git(dir, "worktree", "list", "--porcelain")}\n${this.git(dir, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads")}`;
  }

  contains(dir: string, commit: string): boolean {
    return existsSync(dir) && spawnSync("git", ["merge-base", "--is-ancestor", commit, "HEAD"], { cwd: dir, env: this.env }).status === 0;
  }

  /** 把报错里的命令原样交给 sh 跑，返回退出码与输出。 */
  runInShell(command: string): { readonly code: number | null; readonly output: string } {
    const out = spawnSync("sh", ["-c", command], { cwd: this.root, env: this.env, encoding: "utf8" });
    return { code: out.status, output: `${out.stdout}${out.stderr}` };
  }

  /** 跟仓库有关的命令真跑，其余（预检、模型核对、投放）交给 #855 假设备。 */
  wrapClient(base: HerdrClientPort): HerdrClientPort {
    return { ...base, execOnMachine: (params) => (this.isRepoCommand(params) ? this.exec(params) : base.execOnMachine(params)) };
  }

  private copyClone(dir: string): void {
    cpSync(join(this.template.dir, this.source), dir, { recursive: true });
  }

  private isRepoCommand(params: RemoteExecParams): boolean {
    const bin = basename(params.argv[0] ?? "");
    if (bin === "git" || bin === "pwd") return true;
    const text = [params.cwd ?? "", ...params.argv].join(" ");
    return REAL_BINS.has(bin) && (text.includes(this.root) || /\bgit /u.test(text));
  }

  private exec(params: RemoteExecParams): Promise<HerdrExecResult> {
    const [bin = "", ...args] = params.argv;
    if (this.fetchTimesOut && /\bfetch\b/u.test(params.argv.join(" "))) return Promise.resolve(fakeHcExecResult({ code: null, timedOut: true }));
    return new Promise((resolve) => {
      const options = { cwd: params.cwd ?? this.landing, env: this.env, encoding: "buffer", timeout: params.timeoutSeconds * 1_000 } as const;
      const child = execFile(bin, args, options, (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof err.code === "number" ? err.code : 127;
        resolve(fakeHcExecResult({ stdout, stderr, code, timedOut: err?.killed === true }));
      });
      if (params.inputBase64 === undefined) child.stdin?.end();
      else child.stdin?.end(Buffer.from(params.inputBase64, "base64"));
    });
  }
}

export interface WorldOptions {
  /** 默认 true；false = 远端主干前进以后，本地还没 fetch 过。 */
  readonly fetched?: boolean;
  /** 默认 true；false = 目标机器上还没有这个仓库。 */
  readonly cloned?: boolean;
  readonly repoName?: string;
  /** 追加到编排配置里的 [roles.*] 段。 */
  readonly roles?: string;
}

export interface FreshnessRig {
  readonly h: SpawnHarness;
  readonly server: RunningServer;
  readonly groupId: string;
  readonly world: FreshnessWorld;
}

/** 假 tailscale：把收到的参数记进 `log`，只回「没在运行」。 */
function writeFakeTailscale(dir: string, log: string): string {
  const bin = join(dir, "fake-tailscale");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nprintf '%s\\n' '{"BackendState":"Stopped"}'\n`, { encoding: "utf8", mode: 0o755 });
  return bin;
}

const runningServers: RunningServer[] = [];

/** 先关后台，再删 #805 夹具建的临时目录。 */
export async function cleanupFreshness(): Promise<void> {
  while (runningServers.length > 0) await runningServers.pop()?.stop();
  await runCleanups();
}

async function startIsolatedServer(root: string, toml: string, ports: Pick<SpawnHarness["spawn"], "client" | "dispatch">): Promise<RunningServer> {
  const home = join(root, "home");
  const tailscaleLog = join(root, "tailscale-calls.log");
  mkdirSync(join(home, "config"), { recursive: true });
  updateOwnerQuoteCache({ cacheDir: join(home, ".cache", "orca-board", "owner-quote"), roots: [] });
  writeFileSync(join(home, "config", "orchestration.toml"), toml, "utf8");
  const server = await startServer({
    sessionLocator: { locate: () => Promise.resolve({ kind: "empty" }) }, boardDistDir: "",
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0", ORCA_TAILSCALE_BIN: writeFakeTailscale(root, tailscaleLog) }, homeDir: home },
    herdrClient: ports.client, herdrDispatch: ports.dispatch,
  });
  runningServers.push(server);
  await vi.waitFor(() => {
    expect(existsSync(tailscaleLog) ? readFileSync(tailscaleLog, "utf8") : "", "the fake tailscale must be the one that gets called").toContain("status --json");
  }, SETTLE);
  return server;
}

export async function bootFreshness(template: FreshnessTemplate, options: WorldOptions = {}): Promise<FreshnessRig> {
  const h = await createSpawnHarness();
  const root = realpathSync(h.root);
  const world = new FreshnessWorld(template, join(root, "freshness"), options);
  const ports = { client: world.wrapClient(h.spawn.client), dispatch: h.spawn.dispatch };
  const server = await startIsolatedServer(root, `${BASE_TOML}${options.roles ?? ""}`, ports);
  const { groupId } = await startGroup(server);
  return { h, server, groupId, world };
}
