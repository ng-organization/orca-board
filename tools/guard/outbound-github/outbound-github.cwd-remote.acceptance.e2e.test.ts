/**
 * 验收预写测试：小单 #333 gh 替身在没给 -R、没设 GH_REPO 时核对当前目录的 git 远端是不是绑定仓库（端到端）。
 *
 * 做法照 outbound-github.no-text-writes.acceptance.e2e.test.ts：起替身启动脚本（tools/check-outbound-github.ts），
 * 真 gh 换成假脚本，假脚本把收到的参数逐个记进文件、退出 0。只测外面看得到的：退出码、stderr、假的真 gh 收到的调用。
 * 当前目录是测试里用真 git 现造的临时仓库，远端网址只写进配置、不连（不联网）。仓库名都是假的：
 * 绑定仓库 fake-owner/fake-repo（ORCA_BOARD_BOUND_REPO），别的仓库 other-org/other-repo。
 * 子进程只带测试给的环境：PATH 只有替身、假的真 gh 和隔离工具目录（真 git、gitleaks 等），HOME 指到临时目录，
 * 不读本机全局 git 配置，GIT_CEILING_DIRECTORIES 设成临时目录的上一级；
 * ORCA_BOARD_REAL_GIT 给真 git（标准 6 故意给坏的除外）。
 *
 * 「拦下」= 退出 1、stderr 含「已拦下」、真 gh 一次没调；「放行」= 退出码跟假的真 gh 一样是 0、真 gh 只调一次、参数原样；
 * 标准 6 的「拒绝放行」= 退出码非 0、真 gh 一次没调。
 * 标准 2、3、5 是放行和「照旧」类的钉子，功能没做时也过（做了不能把它们改坏）；标准 1、4、6 功能没做时跑不过。
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  buildFakePrivateConfigToml,
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { OUTBOUND_GH_SCRIPT } from "./outbound-gh-test-fixture.ts";

const BOUND = "fake-owner/fake-repo";
const OTHER = "other-org/other-repo";
const ARG_SEP = "\u001f";
const GIT_ISOLATION_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } as const;

type EnvOverrides = Readonly<Record<string, string | undefined>>;
type Args = readonly string[];

const RUN_RERUN: Args = ["run", "rerun", "1"];
const ISSUE_COMMENT: Args = ["issue", "comment", "1", "--body", "hello"];
const ISSUE_VIEW: Args = ["issue", "view", "1"];
const API_PLACEHOLDER_POST: Args = ["api", "-X", "POST", "repos/:owner/:repo/actions/runs/1/rerun-failed-jobs"];

/** 标准 1 列的几类依赖当前仓库的命令：无文字写、发文字（内容干净）、读仓库、带占位符的 gh api。 */
const REPO_CONTEXT_COMMANDS: readonly Args[] = [
  RUN_RERUN,
  ["run", "cancel", "1"],
  ISSUE_COMMENT,
  ISSUE_VIEW,
  ["pr", "list"],
  API_PLACEHOLDER_POST,
  ["api", "-X", "POST", "repos/{owner}/{repo}/actions/runs/1/rerun-failed-jobs"],
  ["api", "repos/{owner}/{repo}/pulls"],
];

/** 上面四类各挑一条，用在别的远端写法、多远端、没设绑定仓库、标准 6 这些组合里，免得用例成倍增长。 */
const ONE_PER_KIND: readonly Args[] = [RUN_RERUN, ISSUE_COMMENT, ISSUE_VIEW, API_PLACEHOLDER_POST];

const NO_REPO_CONTEXT_COMMANDS: readonly Args[] = [["--version"], ["--help"], ["auth", "status"], ["run", "rerun", "--help"]];

type RemoteForm = readonly [label: string, url: string | ((root: string) => string)];

const OTHER_REMOTE_FORMS: readonly RemoteForm[] = [
  ["HTTPS", `https://github.com/${OTHER}.git`],
  ["SSH git@github.com:", `git@github.com:${OTHER}.git`],
  ["SSH ssh://", `ssh://git@github.com/${OTHER}`],
];

const BOUND_REMOTE_FORMS: readonly RemoteForm[] = [
  ["HTTPS 带 .git", `https://github.com/${BOUND}.git`],
  ["HTTPS 不带 .git", `https://github.com/${BOUND}`],
  ["SSH git@github.com:", `git@github.com:${BOUND}.git`],
  ["SSH ssh://", `ssh://git@github.com/${BOUND}.git`],
  ["HTTPS 大小写不同", "https://github.com/Fake-Owner/Fake-Repo.git"],
  ["SSH 全大写、不带 .git", "git@github.com:FAKE-OWNER/FAKE-REPO"],
];

/** 配了远端，但没有一个解析到绑定仓库：本地路径、file://、owner/repo 相同但 host 不同。 */
const UNRESOLVABLE_REMOTE_FORMS: readonly RemoteForm[] = [
  ["本地路径", (root) => join(root, "local-remote.git")],
  ["file:// 本地路径", (root) => `file://${join(root, "local-remote.git")}`],
  ["别的 host（HTTPS gitlab.com）", `https://gitlab.com/${BOUND}.git`],
  ["别的 host（SSH gitlab.com）", `git@gitlab.com:${BOUND}.git`],
  ["别的 host（企业版域名）", `https://ghe.example.com/${BOUND}.git`],
];

/** remotes 是 [远端名, 网址]；ghResolvedBase 给这个远端设 remote.<name>.gh-resolved=base。 */
interface RepoSpec {
  readonly remotes: readonly RemoteForm[];
  readonly ghResolvedBase?: string;
}

const MULTI_REMOTES: readonly RemoteForm[] = [
  ["origin", `https://github.com/${BOUND}.git`],
  ["upstream", `https://github.com/${OTHER}.git`],
];

const originOnly = (forms: readonly RemoteForm[], kind: string): Array<readonly [string, RepoSpec]> =>
  forms.map(([label, url]) => [`${kind} ${label}`, { remotes: [["origin", url]] }]);

/** 键 → 仓库怎么造；null 表示普通目录（不是 git 仓库）。 */
const REPO_SPECS = new Map<string, RepoSpec | null>([
  ["plain", null],
  ["no-remote", { remotes: [] }],
  ["multi", { remotes: MULTI_REMOTES }],
  ["multi-base-origin", { remotes: MULTI_REMOTES, ghResolvedBase: "origin" }],
  ["multi-base-upstream", { remotes: MULTI_REMOTES, ghResolvedBase: "upstream" }],
  ...originOnly(OTHER_REMOTE_FORMS, "other"),
  ...originOnly(BOUND_REMOTE_FORMS, "bound"),
  ...originOnly(UNRESOLVABLE_REMOTE_FORMS, "unresolvable"),
]);

const OTHER_HTTPS = "other HTTPS";
const BOUND_HTTPS = "bound HTTPS 带 .git";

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

/** 三种坏的 ORCA_BOARD_REAL_GIT：不存在、存在但不可执行、git 替身（带替身标记，实际把参数转给真 git，不查就会「能用」）。 */
async function writeBadGits(root: string, realGitPath: string): Promise<{ missing: string; notExecutable: string; shim: string }> {
  const dir = join(root, "bad-git");
  await mkdir(dir);
  const forward = `exec "${realGitPath}" "$@"\n`;
  const notExecutable = join(dir, "git-not-executable");
  await writeFile(notExecutable, `#!/usr/bin/env bash\n${forward}`, "utf8");
  await chmod(notExecutable, 0o644);
  const shim = join(dir, "git-shim");
  await writeExecutableScript(shim, `#!/usr/bin/env bash\n# 模拟 git 替身（check-git-push.ts 启动脚本）\n${forward}`);
  return { missing: join(dir, "no-such-git"), notExecutable, shim };
}

async function makeRepo(git: (cwd: string, args: Args) => Promise<string>, root: string, dir: string, spec: RepoSpec | null): Promise<void> {
  await mkdir(dir, { recursive: true });
  if (spec === null) return;
  await git(dir, ["init", "-q", "-b", "main"]);
  for (const [name, url] of spec.remotes) {
    await git(dir, ["remote", "add", name, typeof url === "string" ? url : url(root)]);
  }
  if (spec.ghResolvedBase !== undefined) await git(dir, ["config", `remote.${spec.ghResolvedBase}.gh-resolved`, "base"]);
}

async function buildFixture() {
  const root = await mkdtemp(join(tmpdir(), "orca-gh-cwd-remote-"));
  const tools = await createIsolatedToolBin({ dir: join(root, "tool-bin"), hostEnv: process.env, includeGit: true, includeGitleaks: true });
  const { realGitPath, gitleaksPath } = tools;
  if (realGitPath === null || gitleaksPath === null) throw new Error("测试环境缺少真 git 或 gitleaks");
  const homeDir = join(root, "fake-home");
  await mkdir(homeDir);
  const privateConfigPath = join(root, "fake-gitleaks-private.toml");
  await writeFile(privateConfigPath, buildFakePrivateConfigToml(), "utf8");
  const gitEnv = { PATH: tools.binDir, HOME: homeDir, ...GIT_ISOLATION_ENV };
  const git = (cwd: string, args: Args): Promise<string> => runRealGit(realGitPath, cwd, args, gitEnv);
  await git(root, ["init", "--bare", "-q", join(root, "local-remote.git")]);
  const repoDirs = new Map<string, string>();
  for (const [index, [key, spec]] of [...REPO_SPECS].entries()) {
    const dir = join(root, "repos", `r${String(index)}`);
    await makeRepo(git, root, dir, spec);
    repoDirs.set(key, dir);
  }
  const badGits = await writeBadGits(root, realGitPath);
  return { root, homeDir, toolBinDir: tools.binDir, realGitPath, gitleaksPath, privateConfigPath, repoDirs, badGits, ...(await writeGhScripts(root)) };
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

function repoDir(key: string): string {
  const dir = get().repoDirs.get(key);
  if (dir === undefined) throw new Error(`没有这个夹具仓库：${key}`);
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
    ORCA_BOARD_BOUND_REPO: BOUND,
    ...extra,
  };
}

interface Outcome {
  readonly exitCode: number | null;
  readonly saysBlocked: boolean;
  readonly realGhCalls: readonly Args[];
}

/** 在 cwd 里经替身跑一次 gh；只记这一次真 gh 收到的调用。 */
async function gh(cwd: string, args: Args, extraEnv: EnvOverrides = {}): Promise<{ outcome: Outcome; stderr: string }> {
  const c = get();
  await writeFile(c.recordFile, "", "utf8");
  const res = await spawnCommand({ bin: c.shimBin, args, cwd, env: shimEnv(extraEnv) });
  const lines = (await readFile(c.recordFile, "utf8")).split("\n").filter((line) => line.length > 0);
  const realGhCalls = lines.map((line) => line.split(ARG_SEP));
  return { outcome: { exitCode: res.code, saysBlocked: res.stderr.includes("已拦下"), realGhCalls }, stderr: res.stderr };
}

const BLOCKED: Outcome = { exitCode: 1, saysBlocked: true, realGhCalls: [] };
const passedThrough = (args: Args): Outcome => ({ exitCode: 0, saysBlocked: false, realGhCalls: [[...args]] });

type Expectation = "blocked" | "passed" | "refused";

/** 同一目录、同一环境下把一组命令各跑一次，返回 {命令: 结果}、{命令: 期望} 和每次的 stderr。 */
async function runEach(cwd: string, cmds: readonly Args[], expectation: Expectation, extraEnv: EnvOverrides = {}) {
  const actual: Record<string, unknown> = {};
  const want: Record<string, unknown> = {};
  const logs: string[] = [];
  for (const args of cmds) {
    const { outcome, stderr } = await gh(cwd, args, extraEnv);
    const key = args.join(" ");
    const refused = { refused: outcome.exitCode !== 0, realGhCalls: outcome.realGhCalls };
    actual[key] = expectation === "refused" ? refused : outcome;
    want[key] = { blocked: BLOCKED, passed: passedThrough(args), refused: { refused: true, realGhCalls: [] } }[expectation];
    logs.push(`gh ${key} => ${stderr}`);
  }
  return { actual, want, log: logs.join("\n----\n") };
}

for (const [index, [label]] of OTHER_REMOTE_FORMS.entries()) {
  for (const args of index === 0 ? REPO_CONTEXT_COMMANDS : ONE_PER_KIND) {
    it(`标准1：当前目录远端是别的仓库（${label}），不带 -R、不设 GH_REPO 跑 gh ${args.join(" ")}——拦下，stderr 指出与绑定仓库不一致，不调真 gh`, async () => {
      const run = await gh(repoDir(`other ${label}`), args);
      expect(run.outcome, run.stderr).toEqual(BLOCKED);
      expect(run.stderr, "应指出跟绑定仓库不一致").toContain("不一致");
      expect(run.stderr, "应指出跟绑定仓库不一致").toContain("绑定");
    });
  }
}

for (const [index, [label]] of BOUND_REMOTE_FORMS.entries()) {
  for (const args of index === 0 ? REPO_CONTEXT_COMMANDS : ONE_PER_KIND) {
    it(`标准2：当前目录远端是绑定仓库（${label}），不带 -R、不设 GH_REPO 跑 gh ${args.join(" ")}——放行，参数原样交给真 gh`, async () => {
      const run = await gh(repoDir(`bound ${label}`), args);
      expect(run.outcome, run.stderr).toEqual(passedThrough(args));
    });
  }
}

type ExplicitCase = readonly [how: string, args: Args, env?: EnvOverrides];
const BOUND_URL = `https://github.com/${BOUND}`;
const OTHER_URL = `https://github.com/${OTHER}`;

const EXPLICIT_BOUND_CASES: readonly ExplicitCase[] = [
  ["-R 绑定仓库", ["run", "rerun", "1", "-R", BOUND]],
  ["--repo 绑定仓库", ["run", "cancel", "1", "--repo", BOUND]],
  ["-R 绑定仓库", ["issue", "view", "1", "-R", BOUND]],
  ["--repo 绑定仓库", ["pr", "list", "--repo", BOUND]],
  ["-R 绑定仓库", ["issue", "comment", "1", "--body", "hello", "-R", BOUND]],
  ["位置 URL 指向绑定仓库", ["issue", "view", `${BOUND_URL}/issues/1`]],
  ["位置 URL 指向绑定仓库", ["pr", "view", `${BOUND_URL}/pull/1`]],
  ["位置 URL 指向绑定仓库", ["issue", "comment", `${BOUND_URL}/issues/1`, "--body", "hello"]],
  ["gh api 写具体的绑定仓库路径", ["api", "-X", "POST", `repos/${BOUND}/actions/runs/1/rerun-failed-jobs`]],
  ["gh api 写具体的绑定仓库路径", ["api", `repos/${BOUND}/pulls`]],
  ...REPO_CONTEXT_COMMANDS.map((args): ExplicitCase => ["GH_REPO=绑定仓库", args, { GH_REPO: BOUND }]),
];

const EXPLICIT_OTHER_CASES: readonly ExplicitCase[] = [
  ["-R 别的仓库", ["run", "rerun", "1", "-R", OTHER]],
  ["--repo 别的仓库", ["issue", "view", "1", "--repo", OTHER]],
  ["-R 别的仓库", ["issue", "comment", "1", "--body", "hello", "-R", OTHER]],
  ["位置 URL 指向别的仓库", ["issue", "view", `${OTHER_URL}/issues/1`]],
  ["位置 URL 指向别的仓库", ["pr", "view", `${OTHER_URL}/pull/1`]],
  ["gh api 写具体的别的仓库路径", ["api", "-X", "POST", `repos/${OTHER}/actions/runs/1/rerun-failed-jobs`]],
  ...ONE_PER_KIND.map((args): ExplicitCase => ["GH_REPO=别的仓库", args, { GH_REPO: OTHER }]),
];

for (const [how, args, env] of EXPLICIT_BOUND_CASES) {
  it(`标准3：在远端指向别的仓库的目录里，${how}跑 gh ${args.join(" ")}——按显式目标放行，参数原样交给真 gh`, async () => {
    const run = await gh(repoDir(OTHER_HTTPS), args, env);
    expect(run.outcome, run.stderr).toEqual(passedThrough(args));
  });
}

for (const [how, args, env] of EXPLICIT_OTHER_CASES) {
  it(`标准3：在绑定仓库目录里，${how}跑 gh ${args.join(" ")}——照旧拦下`, async () => {
    const run = await gh(repoDir(BOUND_HTTPS), args, env);
    expect(run.outcome, run.stderr).toEqual(BLOCKED);
  });
}

type Scenario = readonly [name: string, repoKey: string, expectation: Expectation, env?: () => EnvOverrides];
const gitDirOfOther = (): EnvOverrides => ({ GIT_DIR: join(repoDir(OTHER_HTTPS), ".git") });
const unbound = (more: () => EnvOverrides = () => ({})) => (): EnvOverrides => ({ ORCA_BOARD_BOUND_REPO: undefined, ...more() });

const SCENARIOS: readonly Scenario[] = [
  ["标准4：仓库有 origin（绑定仓库）和 upstream（别的仓库）、没设 gh-resolved——拦下", "multi", "blocked"],
  ["标准4：同上，remote.origin.gh-resolved=base 锁到指向绑定仓库的 origin——放行", "multi-base-origin", "passed"],
  ["标准4：同上，remote.upstream.gh-resolved=base 锁到指向别的仓库的 upstream——拦下", "multi-base-upstream", "blocked"],
  ["标准4：当前目录不是 git 仓库、GIT_DIR 指向别的仓库的 .git——拦下", "plain", "blocked", gitDirOfOther],
  ["标准5：没设 ORCA_BOARD_BOUND_REPO，远端是别的仓库（HTTPS）——照旧交给真 gh", OTHER_HTTPS, "passed", unbound()],
  ["标准5：没设 ORCA_BOARD_BOUND_REPO，远端是别的仓库（SSH）——照旧交给真 gh", "other SSH git@github.com:", "passed", unbound()],
  ["标准5：没设 ORCA_BOARD_BOUND_REPO，origin、upstream 两个远端、没设 gh-resolved——照旧交给真 gh", "multi", "passed", unbound()],
  ["标准5：没设 ORCA_BOARD_BOUND_REPO，gh-resolved=base 锁到别的仓库——照旧交给真 gh", "multi-base-upstream", "passed", unbound()],
  ["标准5：没设 ORCA_BOARD_BOUND_REPO，远端只有本地路径——照旧交给真 gh", "unresolvable 本地路径", "passed", unbound()],
  ["标准5：没设 ORCA_BOARD_BOUND_REPO，远端只在别的 host——照旧交给真 gh", "unresolvable 别的 host（HTTPS gitlab.com）", "passed", unbound()],
  ["标准5：没设 ORCA_BOARD_BOUND_REPO，非 git 目录、GIT_DIR 指向别的仓库的 .git——照旧交给真 gh", "plain", "passed", unbound(gitDirOfOther)],
  ...UNRESOLVABLE_REMOTE_FORMS.map(([label]): Scenario => [
    `标准6：仓库只配了${label}的远端（没有远端解析到绑定仓库）——拒绝放行、不调真 gh`,
    `unresolvable ${label}`,
    "refused",
  ]),
];

for (const [name, repoKey, expectation, env] of SCENARIOS) {
  it(`${name}（不带 -R、不设 GH_REPO，每类命令各一条）`, async () => {
    const r = await runEach(repoDir(repoKey), ONE_PER_KIND, expectation, env?.());
    expect(r.actual, r.log).toEqual(r.want);
  });
}

for (const args of NO_REPO_CONTEXT_COMMANDS) {
  it(`标准5：在远端指向别的仓库的目录里跑不需要仓库上下文的 gh ${args.join(" ")}——放行`, async () => {
    const run = await gh(repoDir(OTHER_HTTPS), args);
    expect(run.outcome, run.stderr).toEqual(passedThrough(args));
  });
}

for (const [where, repoKey] of [["非 git 目录（没设 GIT_DIR）", "plain"], ["没有任何远端的 git 仓库", "no-remote"]] as const) {
  it(`标准5：在${where}里不带 -R、不设 GH_REPO——各类命令照旧交给真 gh`, async () => {
    const r = await runEach(repoDir(repoKey), REPO_CONTEXT_COMMANDS, "passed");
    expect(r.actual, r.log).toEqual(r.want);
  });
}

const BAD_GIT_LABELS = [
  ["missing", "指向不存在的文件"],
  ["notExecutable", "指向不可执行的文件"],
  ["shim", "指向 git 替身"],
] as const;

for (const [kind, label] of BAD_GIT_LABELS) {
  it(`标准6：在绑定仓库目录里，显式给的 ORCA_BOARD_REAL_GIT ${label}，不带 -R、不设 GH_REPO——拒绝放行、不调真 gh`, async () => {
    const r = await runEach(repoDir(BOUND_HTTPS), ONE_PER_KIND, "refused", { ORCA_BOARD_REAL_GIT: get().badGits[kind] });
    expect(r.actual, r.log).toEqual(r.want);
  });
}
