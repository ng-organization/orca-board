/**
 * 验收预写测试：小单 #795（功能工单 #778 第二部分）——推送检查的绑定仓库支持曾用地址
 * （ORCA_BOARD_BOUND_REPO_ALIASES），以及工具层写死的旧仓库名改成新地址。
 *
 * 做法照 outbound-github.cwd-remote.acceptance.e2e.test.ts：起替身启动脚本（tools/check-outbound-github.ts），
 * 真 gh 换成假脚本，假脚本把收到的参数逐个记进文件、退出 0。只测外面看得到的：退出码、stderr、假的真 gh 收到的调用。
 * 当前目录是测试里用真 git 现造的临时仓库，远端网址只写进配置、不连（不联网）。仓库名都是假的：
 * 新地址 fake-new-org/fake-repo、旧地址 fake-old-org/fake-repo，两者构成同一绑定仓库的等价集合；
 * 集合外的 other-org/other-repo、fake-new-org/other-repo、fake-old-org/other-repo。
 * 两种配法都跑：正向（绑定新地址、别名旧地址）、反向（绑定旧地址、别名新地址）。
 * 子进程只带测试给的环境：PATH 只有替身、假的真 gh 和隔离工具目录（真 git、gitleaks 等），HOME 指到临时目录，
 * 不读本机全局 git 配置，GIT_CEILING_DIRECTORIES 设成临时目录的上一级。
 *
 * 「拦下」= 退出 1、stderr 含「已拦下」、真 gh 一次没调；「放行」= 退出 0、真 gh 只调一次、参数原样；
 * 标准 3 非法别名的「拒绝」= 退出码非 0、真 gh 一次没调。
 * 功能没做时跑不过的：标准 1、标准 4、标准 2 里指向别名那一侧的放行、标准 3 的非法别名；
 * 标准 2 里指向绑定地址那一侧的放行和标准 3 其余拦下是「照旧」类的钉子，功能没做时也过（做了不能改坏）。
 * 标准 4 后半句（既有 outbound-github 测试与全仓 pnpm run check 全绿）在验收时整体跑，不在本文件里。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  buildFakePrivateConfigToml,
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { OUTBOUND_GH_SCRIPT } from "./outbound-gh-test-fixture.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const NEW = "fake-new-org/fake-repo";
const OLD = "fake-old-org/fake-repo";
const OTHER = "other-org/other-repo";
const SAME_OWNER_NEW = "fake-new-org/other-repo";
const SAME_OWNER_OLD = "fake-old-org/other-repo";
const OUTSIDE = [OTHER, SAME_OWNER_NEW, SAME_OWNER_OLD] as const;
const ARG_SEP = "\u001f";
const GIT_ISOLATION_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } as const;

type EnvOverrides = Readonly<Record<string, string | undefined>>;
type Args = readonly string[];
type Case = readonly [how: string, args: Args, env?: EnvOverrides];
type Expectation = "blocked" | "passed" | "refused";

const https = (repo: string): string => `https://github.com/${repo}.git`;
const ssh = (repo: string): string => `git@github.com:${repo}.git`;
const issueUrl = (repo: string): string => `https://github.com/${repo}/issues/1`;

const RUN_RERUN: Args = ["run", "rerun", "1"];
const ISSUE_VIEW: Args = ["issue", "view", "1"];
const ISSUE_COMMENT: Args = ["issue", "comment", "1", "-b", "hello"];
const API_PLACEHOLDER_POST: Args = ["api", "-X", "POST", "repos/:owner/:repo/actions/runs/1/rerun-failed-jobs"];
/** 标准 2 点名的四条命令。 */
const FOUR_COMMANDS: readonly Args[] = [RUN_RERUN, ISSUE_VIEW, ISSUE_COMMENT, API_PLACEHOLDER_POST];
/** 组合多的场景里挑两条：不带文字的写命令、发文字命令。 */
const TWO_COMMANDS: readonly Args[] = [RUN_RERUN, ISSUE_COMMENT];

/** 两种配法：正向 = 绑定新地址、别名旧地址；反向 = 绑定旧地址、别名新地址。 */
const CONFIGS: ReadonlyArray<readonly [label: string, env: EnvOverrides]> = [
  ["正向（BOUND=新地址、ALIASES=旧地址）", { ORCA_BOARD_BOUND_REPO: NEW, ORCA_BOARD_BOUND_REPO_ALIASES: OLD }],
  ["反向（BOUND=旧地址、ALIASES=新地址）", { ORCA_BOARD_BOUND_REPO: OLD, ORCA_BOARD_BOUND_REPO_ALIASES: NEW }],
];

interface RepoSpec {
  readonly remotes: ReadonlyArray<readonly [name: string, url: string]>;
  readonly config: ReadonlyArray<readonly [key: string, value: string]>;
}
type RepoRow = readonly [label: string, spec: RepoSpec, cmds: readonly Args[]];

const originOnly = (url: string, config: RepoSpec["config"] = []): RepoSpec => ({ remotes: [["origin", url]], config });
const twoRemotes = (originRepo: string, upstreamRepo: string, base?: "origin" | "upstream"): RepoSpec => ({
  remotes: [["origin", https(originRepo)], ["upstream", https(upstreamRepo)]],
  config: base === undefined ? [] : [[`remote.${base}.gh-resolved`, "base"]],
});
const rewrite = (kind: "insteadOf" | "pushInsteadOf", from: string, to: string): RepoSpec =>
  originOnly(https(from), [[`url.https://github.com/${to}.${kind}`, `https://github.com/${from}`]]);

/** 标准 2：当前目录的远端都在等价集合里（不带 -R、不设 GH_REPO 应放行）。 */
const PASS_REPOS: readonly RepoRow[] = [
  ["origin 指向旧地址（HTTPS）", originOnly(https(OLD)), FOUR_COMMANDS],
  ["origin 指向新地址（HTTPS）", originOnly(https(NEW)), FOUR_COMMANDS],
  ["origin 指向旧地址（SSH）", originOnly(ssh(OLD)), TWO_COMMANDS],
  ["origin 指向新地址（SSH）", originOnly(ssh(NEW)), TWO_COMMANDS],
  ["过渡期多远端 origin 新地址 + upstream 旧地址、没设 gh-resolved", twoRemotes(NEW, OLD), TWO_COMMANDS],
  ["过渡期多远端 origin 新地址 + upstream 旧地址、gh-resolved=base 锁 origin（新地址）", twoRemotes(NEW, OLD, "origin"), TWO_COMMANDS],
  ["过渡期多远端 origin 新地址 + upstream 旧地址、gh-resolved=base 锁 upstream（旧地址）", twoRemotes(NEW, OLD, "upstream"), TWO_COMMANDS],
  ["origin 别的仓库 + upstream 旧地址、gh-resolved=base 锁 upstream（旧地址）", twoRemotes(OTHER, OLD, "upstream"), TWO_COMMANDS],
  ["origin 别的仓库 + upstream 新地址、gh-resolved=base 锁 upstream（新地址）", twoRemotes(OTHER, NEW, "upstream"), TWO_COMMANDS],
];

const outsideLabel = (repo: string): string => `origin 指向等价集合外的 ${repo}`;

/** 标准 3：当前目录的远端（经 git remote -v 及 insteadOf 改写后）落到等价集合外（应拦下）。 */
const BLOCK_REPOS: readonly RepoRow[] = [
  ...OUTSIDE.map((repo): RepoRow => [outsideLabel(repo), originOnly(https(repo)), FOUR_COMMANDS]),
  ["origin 新地址 + upstream 别的仓库、没设 gh-resolved", twoRemotes(NEW, OTHER), TWO_COMMANDS],
  ["origin 旧地址 + upstream 别的仓库、没设 gh-resolved", twoRemotes(OLD, OTHER), TWO_COMMANDS],
  ["origin 旧地址 + upstream 别的仓库、gh-resolved=base 锁 upstream（别的仓库）", twoRemotes(OLD, OTHER, "upstream"), TWO_COMMANDS],
  [`origin 写旧地址、url.insteadOf 改写成 ${OTHER}`, rewrite("insteadOf", OLD, OTHER), TWO_COMMANDS],
  [`origin 写新地址、url.insteadOf 改写成 ${SAME_OWNER_NEW}`, rewrite("insteadOf", NEW, SAME_OWNER_NEW), TWO_COMMANDS],
  [`origin 写旧地址、url.pushInsteadOf 改写成 ${SAME_OWNER_OLD}`, rewrite("pushInsteadOf", OLD, SAME_OWNER_OLD), TWO_COMMANDS],
];

async function writeGhScripts(root: string): Promise<{ shimBin: string; realGhPath: string; recordFile: string }> {
  const shimBin = join(root, "shim-bin", "gh");
  const realGhPath = join(root, "real-bin", "gh");
  const recordFile = join(root, "real-gh-calls.log");
  await mkdir(dirname(shimBin));
  await mkdir(dirname(realGhPath));
  await writeExecutableScript(
    shimBin,
    `#!/usr/bin/env bash\nexec env ORCA_BOARD_GH_SHIM="$0" "${process.execPath}" "${OUTBOUND_GH_SCRIPT}" "$@"\n`,
  );
  const record = `{ first=1; for a in "$@"; do if [ "$first" = 1 ]; then first=0; else printf '\\037'; fi; printf '%s' "$a"; done; printf '\\n'; } >> "${recordFile}"`;
  await writeExecutableScript(realGhPath, `#!/usr/bin/env bash\n${record}\nexit 0\n`);
  return { shimBin, realGhPath, recordFile };
}

async function makeRepo(git: (cwd: string, args: Args) => Promise<string>, dir: string, spec: RepoSpec): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, ["init", "-q", "-b", "main"]);
  for (const [name, url] of spec.remotes) await git(dir, ["remote", "add", name, url]);
  for (const [key, value] of spec.config) await git(dir, ["config", key, value]);
}

async function buildFixture() {
  const root = await mkdtemp(join(tmpdir(), "orca-gh-bound-aliases-"));
  const tools = await createIsolatedToolBin({ dir: join(root, "tool-bin"), hostEnv: process.env, includeGit: true, includeGitleaks: true });
  const { realGitPath, gitleaksPath } = tools;
  if (realGitPath === null || gitleaksPath === null) throw new Error("测试环境缺少真 git 或 gitleaks");
  const homeDir = join(root, "fake-home");
  await mkdir(homeDir);
  const privateConfigPath = join(root, "fake-gitleaks-private.toml");
  await writeFile(privateConfigPath, buildFakePrivateConfigToml(), "utf8");
  const gitEnv = { PATH: tools.binDir, HOME: homeDir, ...GIT_ISOLATION_ENV };
  const git = (cwd: string, args: Args): Promise<string> => runRealGit(realGitPath, cwd, args, gitEnv);
  const plainDir = join(root, "repos", "plain");
  await mkdir(plainDir, { recursive: true });
  const repoDirs = new Map<string, string>();
  for (const [index, [label, spec]] of [...PASS_REPOS, ...BLOCK_REPOS].entries()) {
    const dir = join(root, "repos", `r${String(index)}`);
    await makeRepo(git, dir, spec);
    repoDirs.set(label, dir);
  }
  return { root, homeDir, toolBinDir: tools.binDir, realGitPath, gitleaksPath, privateConfigPath, plainDir, repoDirs, ...(await writeGhScripts(root)) };
}

let ctx: Awaited<ReturnType<typeof buildFixture>> | undefined;

beforeAll(async () => {
  ctx = await buildFixture();
});

afterAll(async () => {
  if (ctx !== undefined) await rm(ctx.root, { recursive: true, force: true });
});

function get(): NonNullable<typeof ctx> {
  if (ctx === undefined) throw new Error("夹具没建好");
  return ctx;
}

function repoDir(label: string): string {
  const dir = get().repoDirs.get(label);
  if (dir === undefined) throw new Error(`没有这个夹具仓库：${label}`);
  return dir;
}

function shimEnv(extra: EnvOverrides): Record<string, string | undefined> {
  const c = get();
  return {
    PATH: [dirname(c.shimBin), dirname(c.realGhPath), c.toolBinDir].join(delimiter),
    HOME: c.homeDir,
    ...GIT_ISOLATION_ENV,
    GIT_CEILING_DIRECTORIES: dirname(c.root),
    ORCA_BOARD_REAL_GH: c.realGhPath,
    ORCA_BOARD_REAL_GIT: c.realGitPath,
    ORCA_BOARD_GITLEAKS_BIN: c.gitleaksPath,
    ORCA_BOARD_PRIVATE_GITLEAKS: c.privateConfigPath,
    ...extra,
  };
}

interface Outcome {
  readonly exitCode: number | null;
  readonly saysBlocked: boolean;
  readonly realGhCalls: readonly Args[];
}

/** 在 cwd 里经替身跑一次 gh；只记这一次真 gh 收到的调用。 */
async function gh(cwd: string, args: Args, env: EnvOverrides): Promise<{ outcome: Outcome; stderr: string }> {
  const c = get();
  await writeFile(c.recordFile, "", "utf8");
  const res = await spawnCommand({ bin: c.shimBin, args, cwd, env: shimEnv(env) });
  const lines = (await readFile(c.recordFile, "utf8")).split("\n").filter((line) => line.length > 0);
  const realGhCalls = lines.map((line) => line.split(ARG_SEP));
  return { outcome: { exitCode: res.code, saysBlocked: res.stderr.includes("已拦下"), realGhCalls }, stderr: res.stderr };
}

function wanted(expectation: Expectation, args: Args): unknown {
  if (expectation === "passed") return { exitCode: 0, saysBlocked: false, realGhCalls: [[...args]] };
  if (expectation === "blocked") return { exitCode: 1, saysBlocked: true, realGhCalls: [] };
  return { refused: true, realGhCalls: [] };
}

/** 同一目录下把一组用例各跑一次，返回 {用例: 结果}、{用例: 期望} 和每次的 stderr。 */
async function runCases(cwd: string, cases: readonly Case[], expectation: Expectation, baseEnv: EnvOverrides) {
  const actual: Record<string, unknown> = {};
  const want: Record<string, unknown> = {};
  const logs: string[] = [];
  for (const [how, args, env] of cases) {
    const { outcome, stderr } = await gh(cwd, args, { ...baseEnv, ...env });
    const key = `${how}：gh ${args.join(" ")}`;
    actual[key] = expectation === "refused" ? { refused: outcome.exitCode !== 0, realGhCalls: outcome.realGhCalls } : outcome;
    want[key] = wanted(expectation, args);
    logs.push(`${key} => ${stderr}`);
  }
  return { actual, want, log: logs.join("\n----\n") };
}

const bare = (cmds: readonly Args[]): readonly Case[] => cmds.map((args): Case => ["不带 -R、不设 GH_REPO", args]);

/** 显式指定目标仓库的几种写法：-R/--repo、位置 URL、gh api 具体路径。 */
const explicitCases = (repo: string): readonly Case[] => [
  ["-R", ["run", "rerun", "1", "-R", repo]],
  ["--repo", ["issue", "view", "1", "--repo", repo]],
  ["-R", ["issue", "comment", "1", "-b", "hello", "-R", repo]],
  ["位置 URL", ["issue", "view", issueUrl(repo)]],
  ["位置 URL", ["issue", "comment", issueUrl(repo), "-b", "hello"]],
  ["gh api 具体路径", ["api", "-X", "POST", `repos/${repo}/actions/runs/1/rerun-failed-jobs`]],
  ["gh api 具体路径", ["api", `repos/${repo}/pulls`]],
];
const ghRepoCases = (repo: string, cmds: readonly Args[]): readonly Case[] =>
  cmds.map((args): Case => [`GH_REPO=${repo}`, args, { GH_REPO: repo }]);

const OLD_REAL_REPO = ["ng-technology-llc", "orca-board"].join("/");
const NEW_REAL_REPO = "ng-organization/orca-board";

for (const file of ["tools/check-pr-guard.ts", "tools/eslint-rules/core/rule-creator.ts"]) {
  it(`标准1：${file} 不再含旧仓库名，已改成 ${NEW_REAL_REPO}`, async () => {
    const text = await readFile(join(REPO_ROOT, file), "utf8");
    expect(text.includes(OLD_REAL_REPO), `${file} 仍含旧仓库名`).toBe(false);
    expect(text).toContain(NEW_REAL_REPO);
  });
}

for (const [configLabel, configEnv] of CONFIGS) {
  for (const [label, , cmds] of PASS_REPOS) {
    it(`标准2：${configLabel}，当前目录${label}，不带 -R、不设 GH_REPO——放行，参数原样交给真 gh`, async () => {
      const r = await runCases(repoDir(label), bare(cmds), "passed", configEnv);
      expect(r.actual, r.log).toEqual(r.want);
    });
  }
  for (const [targetLabel, target, cwdLabel] of [["旧地址", OLD, "origin 指向新地址（HTTPS）"], ["新地址", NEW, "origin 指向旧地址（HTTPS）"]] as const) {
    it(`标准2：${configLabel}，在${cwdLabel}的目录里用 -R/--repo、位置 URL、gh api 具体路径显式指向${targetLabel}——放行，参数原样交给真 gh`, async () => {
      const r = await runCases(repoDir(cwdLabel), explicitCases(target), "passed", configEnv);
      expect(r.actual, r.log).toEqual(r.want);
    });
    it(`标准2：${configLabel}，在${cwdLabel}的目录里设 GH_REPO=${targetLabel}——四条命令都放行，参数原样交给真 gh`, async () => {
      const r = await runCases(repoDir(cwdLabel), ghRepoCases(target, FOUR_COMMANDS), "passed", configEnv);
      expect(r.actual, r.log).toEqual(r.want);
    });
  }
}

for (const [configLabel, configEnv] of CONFIGS) {
  for (const outside of OUTSIDE) {
    it(`标准3：${configLabel}，在 origin 指向新地址的目录里用 -R/--repo、位置 URL、gh api 具体路径指向集合外的 ${outside}——拦下，不调真 gh`, async () => {
      const r = await runCases(repoDir("origin 指向新地址（HTTPS）"), explicitCases(outside), "blocked", configEnv);
      expect(r.actual, r.log).toEqual(r.want);
    });
    it(`标准3：${configLabel}，在 origin 指向旧地址的目录里设 GH_REPO=${outside}——拦下，不调真 gh`, async () => {
      const r = await runCases(repoDir("origin 指向旧地址（HTTPS）"), ghRepoCases(outside, [RUN_RERUN, API_PLACEHOLDER_POST]), "blocked", configEnv);
      expect(r.actual, r.log).toEqual(r.want);
    });
    it(`标准3：${configLabel}，当前目录不是 git 仓库、GIT_DIR 指向远端为 ${outside} 的仓库——拦下，不调真 gh`, async () => {
      const env = { ...configEnv, GIT_DIR: join(repoDir(outsideLabel(outside)), ".git") };
      const r = await runCases(get().plainDir, bare(TWO_COMMANDS), "blocked", env);
      expect(r.actual, r.log).toEqual(r.want);
    });
  }
  for (const [label, , cmds] of BLOCK_REPOS) {
    it(`标准3：${configLabel}，当前目录${label}，不带 -R、不设 GH_REPO——拦下，不调真 gh`, async () => {
      const r = await runCases(repoDir(label), bare(cmds), "blocked", configEnv);
      expect(r.actual, r.log).toEqual(r.want);
    });
  }
}

/** 前两个整串非法；第三个是合法旧地址后跟一个非法条目，不能把非法条目静默丢掉。 */
const INVALID_ALIASES = ["not-a-repo", "foo bar", `${OLD},not-a-repo`] as const;
const INVALID_EXPLICIT_CASES: readonly Case[] = [
  ["-R", ["run", "rerun", "1", "-R", NEW]],
  [`GH_REPO=${NEW}`, ISSUE_VIEW, { GH_REPO: NEW }],
  ["gh api 具体路径", ["api", `repos/${NEW}/pulls`]],
];

for (const aliases of INVALID_ALIASES) {
  const env: EnvOverrides = { ORCA_BOARD_BOUND_REPO: NEW, ORCA_BOARD_BOUND_REPO_ALIASES: aliases };
  const shown = `ORCA_BOARD_BOUND_REPO_ALIASES="${aliases}"`;
  it(`标准3：${shown}（含非法条目），在 origin 指向新地址（绑定仓库）的目录里不带 -R——fail-closed 拒绝，不调真 gh`, async () => {
    const r = await runCases(repoDir("origin 指向新地址（HTTPS）"), bare(FOUR_COMMANDS), "refused", env);
    expect(r.actual, r.log).toEqual(r.want);
  });
  it(`标准3：${shown}（含非法条目），显式 -R、GH_REPO、gh api 指向绑定仓库——fail-closed 拒绝，不调真 gh`, async () => {
    const r = await runCases(repoDir("origin 指向新地址（HTTPS）"), INVALID_EXPLICIT_CASES, "refused", env);
    expect(r.actual, r.log).toEqual(r.want);
  });
  it(`标准3：${shown}（含非法条目），在 origin 指向旧地址的目录里不带 -R——fail-closed 拒绝，不调真 gh`, async () => {
    const r = await runCases(repoDir("origin 指向旧地址（HTTPS）"), bare(TWO_COMMANDS), "refused", env);
    expect(r.actual, r.log).toEqual(r.want);
  });
}

it("标准4：docs/outbound-guard.md 补充了 ORCA_BOARD_BOUND_REPO_ALIASES 的说明", async () => {
  const text = await readFile(join(REPO_ROOT, "docs", "outbound-guard.md"), "utf8");
  expect(text).toContain("ORCA_BOARD_BOUND_REPO_ALIASES");
});
