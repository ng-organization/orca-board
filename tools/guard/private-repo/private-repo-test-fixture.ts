// #775 验收共用夹具：经 git 替身推往「GitHub 上的私有 / 公开仓库」，全程不联网、不碰真 GitHub。
//
// 远端怎么摆：
//   - 本地仓库的远端网址写成 GitHub 的样子（origin = git@github.com:<夹具账号>/ops-private.git，
//     pub = git@github.com:<夹具账号>/ops-public.git），仓库配置里 core.sshCommand 指向一个假 ssh、
//     ssh.variant=simple；假 ssh 按仓库名把 git-receive-pack 转给本机真 git，推进临时目录里对应的裸仓库。
//     这样替身无论从钩子参数、git remote get-url 还是 git config 看，看到的都是同一个 GitHub 网址。
//   - 夹具账号名是编的；不会去连 github.com。
//
// 假 gh 怎么回（替身该用 ORCA_BOARD_REAL_GH 或 PATH 里的 gh 查可见性，两处都指到同一个假 gh）：
//   - 认 `gh repo view [<仓库>|-R <仓库>] --json <字段>`（字段 visibility / isPrivate / nameWithOwner 等，
//     可带 `-q/--jq .字段` 或 `-t/--template {{.字段}}`；不写仓库时按当前目录 origin 的网址找，跟真 gh 只有一个远端时一样）、
//     `gh api [--hostname <主机>] repos/<账号>/<仓库>`（REST，private / visibility，同样可带 --jq）、
//     `gh api graphql`（查询里带 owner / name）。<仓库> 可写 账号/仓库、主机/账号/仓库或各种 GitHub 网址。
//   - 状态文件里登记了哪个 github.com 仓库是 PRIVATE / PUBLIC；没登记的仓库、不是 github.com 的主机一律报错退出。
//   - mode 不是 normal 时模拟「判断不了」：退出码非 0、连不上网、吐乱码、什么都不吐、少了可见性字段、
//     可见性是认不出的值、一直不返回（两分钟后自己退出）。
//   - 别的命令（如 gh 替身转来的 `issue comment`）一律回 `fake gh ok`、退出码 0。
//   - 每次调用的参数记进日志，测试失败时一并打印，方便看替身到底问了什么。
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { runRealGit, spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { createGitPushFixture, type GitPushFixture } from "../git-push/git-push-test-fixture.ts";

const FIXTURE_OWNER = "orca-board-fixture-owner";
export const PRIVATE_REPO = `${FIXTURE_OWNER}/ops-private`;
const PUBLIC_REPO = `${FIXTURE_OWNER}/ops-public`;
export const PRIVATE_SCP_URL = `git@github.com:${PRIVATE_REPO}.git`;
export const PRIVATE_SSH_URL = `ssh://git@github.com/${PRIVATE_REPO}.git`;
export const PUBLIC_SCP_URL = `git@github.com:${PUBLIC_REPO}.git`;
/** 不是 GitHub 的主机，仓库路径却跟私有仓库一样（假 gh 只认 github.com 上登记过的仓库）。 */
export const OTHER_HOST_URL = `git@git.example.invalid:${PRIVATE_REPO}.git`;

/** 夹具私人词配置（buildFakePrivateConfigToml）里的词和规则名。 */
export const PRIVATE_WORD = "fake-private-codename-xyz99";
export const PRIVATE_RULE_RE = /规则 fake-private-codename(?!-)/u;

export type FakeGhMode =
  | "normal"
  | "exit-nonzero"
  | "network-error"
  | "garbage"
  | "empty"
  | "no-visibility"
  | "odd-visibility"
  | "hang";

const DEFAULT_VISIBILITY: Readonly<Record<string, string>> = {
  [`github.com/${PRIVATE_REPO}`]: "PRIVATE",
  [`github.com/${PUBLIC_REPO}`]: "PUBLIC",
};

export interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface PrivateRepoFixture {
  readonly fx: GitPushFixture;
  /** origin（私有仓库）背后的裸仓库。 */
  readonly privateBare: string;
  /** pub（公开仓库）背后的裸仓库。 */
  readonly publicBare: string;
  readonly fakeGhDir: string;
  /** 经替身推送用的环境：PATH 里有假 gh，ORCA_BOARD_REAL_GH 也指向它。 */
  readonly env: Record<string, string | undefined>;
  readonly setGh: (params: { readonly mode?: FakeGhMode; readonly visibility?: Readonly<Record<string, string>> }) => Promise<void>;
  readonly ghCalls: () => Promise<string>;
  readonly push: (args: readonly string[], env?: Readonly<Record<string, string | undefined>>) => Promise<RunResult>;
  /** 经替身推送，到点还没结束就连同子进程一起杀掉（finished=false）。 */
  readonly pushWithDeadline: (args: readonly string[], deadlineMs: number) => Promise<RunResult & { readonly finished: boolean }>;
  readonly headOf: (bare: string, ref?: string) => Promise<string | null>;
  readonly commit: (files: Readonly<Record<string, string>>, message: string) => Promise<string>;
}

// 假 gh 的主体（前面由 fakeGhScript 补上 STATE_FILE / LOG_FILE / REAL_GIT 三个常量）。
const FAKE_GH_BODY = String.raw`
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
fs.appendFileSync(LOG_FILE, JSON.stringify(args) + "\n");
const state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
function die(msg) { process.stderr.write(msg + "\n"); process.exit(1); }
function flag(names) {
  for (let i = 0; i < args.length; i += 1) {
    for (const n of names) {
      if (args[i] === n) return args[i + 1];
      if (n.startsWith("--") && args[i].startsWith(n + "=")) return args[i].slice(n.length + 1);
    }
  }
  return undefined;
}
const VALUE_FLAGS = new Set(["-R", "--repo", "--json", "-q", "--jq", "-t", "--template", "--hostname", "-H", "--header", "-X", "--method", "-f", "-F", "--raw-field", "--field", "-b", "--branch"]);
function positionals(from) {
  const out = [];
  for (let i = from; i < args.length; i += 1) {
    if (VALUE_FLAGS.has(args[i])) { i += 1; continue; }
    if (args[i].startsWith("-")) continue;
    out.push(args[i]);
  }
  return out;
}
const defaultHost = (process.env.GH_HOST || "github.com").toLowerCase();
function parseRepo(raw, host) {
  const s = String(raw).trim().replace(/\/$/, "").replace(/\.git$/, "");
  let m = /^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+)$/i.exec(s);
  if (m) return { host: m[1], owner: m[2], repo: m[3] };
  m = /^(?:[^@/:]+@)?([^/:]+):([^/]+)\/([^/]+)$/.exec(s);
  if (m) return { host: m[1], owner: m[2], repo: m[3] };
  m = /^([^/]+\.[^/]+)\/([^/]+)\/([^/]+)$/.exec(s);
  if (m) return { host: m[1], owner: m[2], repo: m[3] };
  m = /^([^/]+)\/([^/]+)$/.exec(s);
  if (m) return { host: host, owner: m[1], repo: m[2] };
  return null;
}
function originRepo() {
  try {
    const url = execFileSync(REAL_GIT, ["config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim();
    return parseRepo(url, defaultHost);
  } catch { return null; }
}
function target() {
  if (args[0] === "repo" && args[1] === "view") {
    const raw = flag(["-R", "--repo"]) ?? positionals(2)[0];
    return { kind: "view", ref: raw === undefined ? originRepo() : parseRepo(raw, defaultHost) };
  }
  if (args[0] === "api") {
    const host = (flag(["--hostname"]) || defaultHost).toLowerCase();
    const ep = positionals(1)[0] ?? "";
    if (ep === "graphql") {
      const all = args.join(" ");
      const owner = (/owner\s*[:=]\s*\\?"?([A-Za-z0-9._-]+)/.exec(all) || [])[1];
      const name = (/(?:name|repo)\s*[:=]\s*\\?"?([A-Za-z0-9._-]+)/.exec(all) || [])[1];
      return { kind: "graphql", ref: owner && name ? { host: host, owner: owner, repo: name } : null };
    }
    const m = /(?:^|\/)repos\/([^/?#]+)\/([^/?#]+)\/?(?:[?#].*)?$/.exec(ep);
    const full = /^https?:\/\/api\.github\.com\//i.test(ep);
    return { kind: "rest", ref: m ? { host: full ? "github.com" : host, owner: m[1], repo: m[2] } : null };
  }
  return { kind: "other", ref: null };
}
const t = target();
if (t.kind === "other") { process.stdout.write("fake gh ok\n"); process.exit(0); }
const mode = state.mode;
if (mode === "hang") { setTimeout(() => process.exit(1), 120000); return; }
if (mode === "exit-nonzero") die("HTTP 502: Bad Gateway (https://api.github.com/graphql)");
if (mode === "network-error") die("error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com");
if (mode === "garbage") { process.stdout.write("<!DOCTYPE html><html><body>Unicorn! 502</body></html>\n"); process.exit(0); }
if (mode === "empty") process.exit(0);
if (t.ref === null) die("fake gh: 看不出要查哪个仓库 " + args.join(" "));
const host = String(t.ref.host).toLowerCase();
if (host !== "github.com") die("HTTP 401: Bad credentials (https://" + host + "/api/v3/) - not logged into " + host);
const key = host + "/" + t.ref.owner.toLowerCase() + "/" + t.ref.repo.toLowerCase();
const vis = state.visibility[key];
if (vis === undefined) {
  if (t.kind === "rest") die("gh: Not Found (HTTP 404)");
  die("GraphQL: Could not resolve to a Repository with the name '" + t.ref.owner + "/" + t.ref.repo + "'. (repository)");
}
const odd = mode === "odd-visibility";
const missing = mode === "no-visibility";
const isPriv = odd ? null : vis === "PRIVATE";
const gql = { name: t.ref.repo, nameWithOwner: t.ref.owner + "/" + t.ref.repo, owner: { login: t.ref.owner }, url: "https://github.com/" + t.ref.owner + "/" + t.ref.repo, visibility: odd ? "SECRET_TIER" : vis, isPrivate: isPriv };
const rest = { name: t.ref.repo, full_name: t.ref.owner + "/" + t.ref.repo, owner: { login: t.ref.owner }, html_url: gql.url, private: isPriv, visibility: odd ? "secret-tier" : vis.toLowerCase() };
for (const o of [gql, rest]) if (missing) { delete o.visibility; delete o.isPrivate; delete o.private; }
let out;
if (t.kind === "view") {
  const fields = flag(["--json"]);
  if (fields === undefined) { process.stdout.write("name:\t" + gql.nameWithOwner + "\nvisibility:\t" + String(gql.visibility ?? "") + "\n"); process.exit(0); }
  out = {};
  for (const f of fields.split(",")) if (Object.prototype.hasOwnProperty.call(gql, f.trim())) out[f.trim()] = gql[f.trim()];
} else if (t.kind === "graphql") {
  out = { data: { repository: gql } };
} else {
  out = rest;
}
function pick(obj, expr) {
  let cur = obj;
  for (const part of expr.trim().replace(/^\./, "").split(".").filter(Boolean)) cur = cur == null ? undefined : cur[part];
  return cur;
}
function show(v) { return v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v); }
const jq = flag(["-q", "--jq"]);
const tpl = flag(["-t", "--template"]);
if (jq !== undefined) process.stdout.write(show(pick(out, jq)) + "\n");
else if (tpl !== undefined) process.stdout.write(tpl.replace(/\{\{\s*(\.[A-Za-z0-9_.]*)\s*\}\}/g, (all, e) => show(pick(out, e))));
else process.stdout.write(JSON.stringify(out) + "\n");
`;

function fakeGhScript(params: { readonly stateFile: string; readonly logFile: string; readonly realGit: string }): string {
  return [
    `#!${process.execPath}`,
    '"use strict";',
    `const STATE_FILE = ${JSON.stringify(params.stateFile)};`,
    `const LOG_FILE = ${JSON.stringify(params.logFile)};`,
    `const REAL_GIT = ${JSON.stringify(params.realGit)};`,
    FAKE_GH_BODY,
  ].join("\n");
}

function fakeSshScript(params: { readonly realGit: string; readonly privateBare: string; readonly publicBare: string }): string {
  return [
    "#!/bin/bash",
    'cmd="${!#}"',
    'case "$cmd" in',
    "  git-receive-pack\\ *|git-upload-pack\\ *) ;;",
    '  *) echo "fake ssh: 不认的命令：$cmd" >&2; exit 1 ;;',
    "esac",
    'service="${cmd%% *}"',
    'repo_path="${cmd#* }"',
    "repo_path=\"${repo_path//\\'/}\"",
    'name="${repo_path##*/}"',
    'name="${name%.git}"',
    'case "$name" in',
    `  ops-private) bare="${params.privateBare}" ;;`,
    `  ops-public) bare="${params.publicBare}" ;;`,
    '  *) echo "fake ssh: 没有这个仓库：$repo_path" >&2; exit 1 ;;',
    "esac",
    "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX GIT_COMMON_DIR",
    `exec "${params.realGit}" "\${service#git-}" "$bare"`,
    "",
  ].join("\n");
}

function runWithDeadline(params: {
  readonly bin: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly deadlineMs: number;
}): Promise<RunResult & { readonly finished: boolean }> {
  return new Promise((done, fail) => {
    const child = spawn(params.bin, params.args, { cwd: params.cwd, env: params.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let finished = true;
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    const timer = setTimeout(() => {
      finished = false;
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    }, params.deadlineMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ finished, code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

async function wireRemotes(fx: GitPushFixture, fakeSsh: string, publicBare: string): Promise<void> {
  await runRealGit(fx.realGitPath, publicBare, ["init", "--bare", "-q", "-b", "main"], fx.baseEnv);
  for (const cfg of [
    ["config", "core.sshCommand", fakeSsh],
    ["config", "ssh.variant", "simple"],
    ["remote", "set-url", "origin", PRIVATE_SCP_URL],
    ["remote", "add", "pub", PUBLIC_SCP_URL],
    ["fetch", "-q", "origin"],
    ["push", "-q", "pub", "main"],
  ]) {
    await fx.gitLocal(cfg);
  }
}

export async function createPrivateRepoFixture(): Promise<PrivateRepoFixture> {
  const fx = await createGitPushFixture();
  const privateBare = fx.remoteRepo;
  const publicBare = join(fx.tempDir, "public.git");
  const fakeGhDir = join(fx.tempDir, "fake-gh-bin");
  await mkdir(publicBare);
  await mkdir(fakeGhDir);
  const stateFile = join(fx.tempDir, "fake-gh-state.json");
  const logFile = join(fx.tempDir, "fake-gh-calls.log");
  await writeFile(logFile, "", "utf8");
  const fakeGhPath = join(fakeGhDir, "gh");
  await writeExecutableScript(fakeGhPath, fakeGhScript({ stateFile, logFile, realGit: fx.realGitPath }));
  const fakeSsh = join(fx.tempDir, "fake-ssh");
  await writeExecutableScript(fakeSsh, fakeSshScript({ realGit: fx.realGitPath, privateBare, publicBare }));
  const setGh: PrivateRepoFixture["setGh"] = (params) =>
    writeFile(stateFile, JSON.stringify({ mode: params.mode ?? "normal", visibility: params.visibility ?? DEFAULT_VISIBILITY }), "utf8");
  await setGh({});
  await wireRemotes(fx, fakeSsh, publicBare);

  const env: Record<string, string | undefined> = {
    ...fx.baseEnv,
    PATH: [fx.shimDir, fakeGhDir, fx.toolBinDir].join(delimiter),
    ORCA_BOARD_REAL_GH: fakeGhPath,
  };
  const commit: PrivateRepoFixture["commit"] = async (files, message) => {
    for (const [name, text] of Object.entries(files)) {
      await writeFile(join(fx.localRepo, name), text, "utf8");
      await fx.gitLocal(["add", name]);
    }
    await fx.gitLocal(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", message]);
    return fx.gitLocal(["rev-parse", "HEAD"]);
  };
  return {
    fx,
    privateBare,
    publicBare,
    fakeGhDir,
    env,
    setGh,
    ghCalls: () => readFile(logFile, "utf8"),
    push: (args, pushEnv = env) => spawnCommand({ bin: fx.shimGit, args, cwd: fx.localRepo, env: pushEnv }),
    pushWithDeadline: (args, deadlineMs) => runWithDeadline({ bin: fx.shimGit, args, cwd: fx.localRepo, env, deadlineMs }),
    headOf: async (bare, ref = "refs/heads/main") => {
      const res = await spawnCommand({ bin: fx.realGitPath, args: ["rev-parse", "--verify", "-q", ref], cwd: bare, env: fx.baseEnv });
      return res.code === 0 ? res.stdout.trim() : null;
    },
    commit,
  };
}
