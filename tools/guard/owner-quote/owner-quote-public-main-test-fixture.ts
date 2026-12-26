// #474（#392 甲）验收预写共用夹具：推往仓库 main 上已有的句子不算原话。
//
// 夹具里的交办人原话、公开文件内容、仓库、远端网址全是编的，不读本机任何真实对话、原话库缓存和 ~/.config/orca-board/ 下的配置。
//
// 造的东西：
//   - Q：交办人原话（够线），原样写在「公开文件」PUBLIC_FILE 里；
//   - N：交办人原话（够线），没进任何仓库；N 的正中间夹着 N_SHORT——一个在公开文件里也有、但不够线（10 个单位）的短词组，
//     N 去掉 N_SHORT 以后前后两半各自都不够线、拼起来也查不到（第 5 条用，夹具自检里有证明）；
//   - PUBLIC_PROSE：公开文件里别的公开文字（查缓存里是不是只有哈希时用）。
//   - 公开文件名里带 PUBLIC_FILE_STEM（查输出、缓存里有没有路径时用）。
//
// 「本地记下的远端 main」怎么造（夹具不联网）：
//   - 推送：本地 bare 仓库当远端，用真 git 按远端名推过去，refs/remotes/<远端>/main 自然更新；
//   - gh：远端网址写成 https://github.com/<造的组织>/<造的仓库>.git 或 ssh 写法，提交先在本地造好，再用 git update-ref
//     写成 refs/remotes/<远端>/main（或别的远端分支）。
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  DEFAULT_OWNER_QUOTE_PROSE_THRESHOLD_UNITS,
  extractOwnerMessagesFromConversation,
  tokenizeMixedUnits,
} from "@orca-board/leak-scan";
import { runRealGit } from "../../testing/fixtures/guard-runner.ts";
import { createGuardRepoPair } from "../../testing/real-program-guard/guard-workspace.ts";
import { writeClaudeConversation } from "./owner-quote-role-test-fixture.ts";
import { matcherOf, quoteWindows, type Workspace } from "./owner-quote-test-fixture.ts";

/** 交办人原话 Q：够线，原样在公开文件里。 */
export const Q = "每回出新版以前先把改动按模块分组列清楚，模块名字写在最前头，用户看得懂的放上面，内部重构一律放到最后";

/** N 的前半、正中间的短词组、后半。 */
const N_HEAD = "夜里定时任务挂掉以后别急着重试";
const N_SHORT = "先等上一刻钟再试一回";
const N_TAIL = "连着三回都失败就叫醒值班的人";

/** 交办人原话 N：够线，没进任何仓库；正中间夹着公开文件里也有的短词组 N_SHORT。 */
export const N = `${N_HEAD}，${N_SHORT}，${N_TAIL}`;

/** 公开文件里别的公开文字（不是原话）。 */
const PUBLIC_PROSE = "这份笔记记的是组里早就对外讲过的约定，谁都能翻看和转述其中的条目";

/** 公开文件里含 N_SHORT 的那一行（上下文跟 N 不同）。 */
const PUBLIC_SHORT_LINE = `烤箱预热时${N_SHORT}，面包才不会塌`;

const PUBLIC_FILE_STEM = "ledger-zq7";
/** 公开文件（在仓库里的相对路径）。 */
export const PUBLIC_FILE = `docs/${PUBLIC_FILE_STEM}-public.md`;

/** 公开文件内容：Q 写成列表项，标点跟外发时不一定一样。 */
export function publicFileText(): string {
  return ["# 组里的约定（公开）", "", PUBLIC_PROSE, "", `- ${Q}。`, "", `${PUBLIC_SHORT_LINE}。`, ""].join("\n");
}

/** 一行里前半是 Q、后半是 N（第 4 条）。 */
export const Q_THEN_N = `${Q}；${N}`;

/** Q 换几种写法带出去（第 1 条）：原样夹在话里、列表符、反引号、换了标点和空白。 */
export const Q_VARIANTS: readonly { readonly label: string; readonly text: string }[] = [
  { label: "原样夹在话里", text: `按要求：${Q}。` },
  { label: "加列表符", text: `- ${Q}` },
  { label: "包反引号", text: `\`${Q}\`` },
  { label: "换了标点和空白", text: `${Q.replace(/，/gu, " ; ")}！` },
];

/** 不含原话的干净文字。 */
export const CLEAN_LINES = ["这一版只调了构建脚本的参数顺序，跑过一遍全绿", "顺手修了两处拼写，没有别的改动"] as const;

/** 造的 GitHub 组织和仓库（夹具不联网，只看本地引用）。 */
const GH_ORG = "fixture-org-474";
export const GH_REPOS = {
  /** https 写法的远端，main 有 Q。 */
  httpsQ: "pub-notes",
  /** scp 式 ssh 写法的远端，main 有 Q。 */
  scpQ: "pub-notes-scp",
  /** ssh:// 写法的远端，main 有 Q。 */
  sshUrlQ: "pub-notes-sshurl",
  /** 别的仓库：当前仓库有指向它的远端，但它的 main 没有 Q。 */
  otherClean: "side-tools",
  /** 当前仓库没有任何远端指向它。 */
  unknown: "never-cloned",
} as const;

export function ghSlug(repo: string): string {
  return `${GH_ORG}/${repo}`;
}

export function httpsUrl(repo: string): string {
  return `https://github.com/${GH_ORG}/${repo}.git`;
}

export function scpUrl(repo: string): string {
  return `git@github.com:${GH_ORG}/${repo}.git`;
}

export function sshUrl(repo: string): string {
  return `ssh://git@github.com/${GH_ORG}/${repo}.git`;
}

const CLAUDE_SESSION = "6e2b9d41-7c58-4a13-b0f6-2d9e4c1a8f57";

/** 跟真 git 一起用的环境：不读本机全局、系统 git 配置。 */
export const GIT_ISOLATION_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } as const;

export interface PlantedConversations {
  /** 替身子进程要带的 HOME、XDG_*，都在测试临时目录下。 */
  readonly env: Readonly<Record<string, string>>;
  readonly homeDir: string;
  readonly xdgCacheHome: string;
  readonly conversationFile: string;
  readonly sessionId: string;
}

/** 在 Claude Code 根目录下摆一份对话：交办人一小时前说了 Q、N。返回对话文件路径。 */
function plantQuotes(claudeRoot: string): string {
  const at = Date.now() - 3_600_000;
  return writeClaudeConversation(claudeRoot, { sessionId: CLAUDE_SESSION, cwd: "/tmp/public-main", turns: [{ text: Q, at }, { text: N, at }] }).file;
}

/** 照默认位置（$HOME/.claude/projects/...）摆一份夹具对话，替身不用任何参数就该找到；XDG_* 都指到 tempDir 下。 */
export function plantConversations(params: { readonly tempDir: string; readonly homeDir: string }): PlantedConversations {
  const { tempDir, homeDir } = params;
  const xdgDataHome = join(tempDir, "xdg-data");
  const xdgCacheHome = join(tempDir, "xdg-cache");
  const xdgConfigHome = join(tempDir, "xdg-config");
  for (const d of [homeDir, xdgDataHome, xdgCacheHome, xdgConfigHome]) mkdirSync(d, { recursive: true });
  const conversationFile = plantQuotes(join(homeDir, ".claude"));
  return {
    env: { HOME: homeDir, XDG_DATA_HOME: xdgDataHome, XDG_CACHE_HOME: xdgCacheHome, XDG_CONFIG_HOME: xdgConfigHome },
    homeDir,
    xdgCacheHome,
    conversationFile,
    sessionId: CLAUDE_SESSION,
  };
}

// ---------- 真 git 小工具 ----------

export interface GitTool {
  readonly realGitPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export function git(tool: GitTool, cwd: string, args: readonly string[]): Promise<string> {
  return runRealGit(tool.realGitPath, cwd, args, tool.env);
}

/** 在 repoDir 的当前分支上写几份文件（相对路径，自动建目录）并提交，返回提交号。 */
export async function commitFiles(
  tool: GitTool,
  repoDir: string,
  files: Readonly<Record<string, string>>,
  message: string,
): Promise<string> {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repoDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  await git(tool, repoDir, ["add", "--", ...Object.keys(files)]);
  await git(tool, repoDir, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", message]);
  return git(tool, repoDir, ["rev-parse", "HEAD"]);
}

/** 在 base 之上造一个带公开文件的提交（不动当前分支和工作区），返回提交号。 */
async function commitPublicFileOn(tool: GitTool, repoDir: string, base: string): Promise<string> {
  const current = await git(tool, repoDir, ["symbolic-ref", "--short", "HEAD"]);
  await git(tool, repoDir, ["checkout", "-q", "-b", "fixture-tmp-public", base]);
  const sha = await commitFiles(tool, repoDir, { [PUBLIC_FILE]: publicFileText() }, "公开笔记");
  await git(tool, repoDir, ["checkout", "-q", current]);
  await git(tool, repoDir, ["branch", "-q", "-D", "fixture-tmp-public"]);
  return sha;
}

export interface RemoteSpec {
  readonly name: string;
  readonly url: string;
  /** refs/remotes/<name>/main 指向带公开文件（有 Q）的提交，还是只有 README 的干净提交。 */
  readonly mainHasQ: boolean;
  /** 另外再造的远端分支（refs/remotes/<name>/<branch>），都指向带公开文件的提交。 */
  readonly extraBranchesWithQ?: readonly string[];
}

/**
 * 造一个本地仓库给 gh 替身用：main 上只有一个干净提交（README），按 remotes 加远端并用 update-ref 写出远端引用；
 * localMainHasQ 为 true 时本地 main 再多一个带公开文件、没推过的提交。
 */
export async function makeGhRepo(
  tool: GitTool,
  repoDir: string,
  spec: { readonly remotes: readonly RemoteSpec[]; readonly localMainHasQ?: boolean },
): Promise<void> {
  mkdirSync(repoDir, { recursive: true });
  await git(tool, repoDir, ["init", "-q", "-b", "main"]);
  await git(tool, repoDir, ["config", "maintenance.auto", "false"]);
  await git(tool, repoDir, ["config", "gc.auto", "0"]);
  const base = await commitFiles(tool, repoDir, { "README.md": "初始干净内容\n" }, "init");
  const withQ = await commitPublicFileOn(tool, repoDir, base);
  for (const remote of spec.remotes) {
    await git(tool, repoDir, ["remote", "add", remote.name, remote.url]);
    await git(tool, repoDir, ["update-ref", `refs/remotes/${remote.name}/main`, remote.mainHasQ ? withQ : base]);
    for (const branch of remote.extraBranchesWithQ ?? []) {
      await git(tool, repoDir, ["update-ref", `refs/remotes/${remote.name}/${branch}`, withQ]);
    }
  }
  if (spec.localMainHasQ === true) await git(tool, repoDir, ["reset", "-q", "--hard", withQ]);
}

export interface PublicMainWorkspace {
  readonly ws: Workspace;
  readonly tool: GitTool;
  readonly conversationFile: string;
  readonly repoDir: string;
  readonly remoteDir: string;
}

/**
 * 在工作区里摆上 Q、N 的对话和一个仓库：公开文件（含 Q）已推到本地 bare 远端，随后在本地 main 删掉、没推。
 * 所以只有按「本地记下的远端 main」扣才判得对。PATH 里没有 git，只能照 ORCA_BOARD_REAL_GIT 找。
 */
export async function createPublicMainWorkspace(base: Workspace, realGitPath: string): Promise<PublicMainWorkspace> {
  const tool: GitTool = { realGitPath, env: { ...base.env, ...GIT_ISOLATION_ENV } };
  const ws: Workspace = { ...base, env: { ...tool.env, PATH: join(base.dir, "no-tools"), ORCA_BOARD_REAL_GIT: realGitPath } };
  const { localRepo: repoDir, remoteRepo: remoteDir } = await createGuardRepoPair({ dir: ws.dir, realGitPath, env: tool.env });
  await git(tool, repoDir, ["config", "maintenance.auto", "false"]);
  await git(tool, repoDir, ["config", "gc.auto", "0"]);
  await git(tool, remoteDir, ["config", "maintenance.auto", "false"]);
  await git(tool, remoteDir, ["config", "gc.auto", "0"]);
  await git(tool, remoteDir, ["config", "receive.autogc", "false"]);
  await commitFiles(tool, repoDir, { [PUBLIC_FILE]: publicFileText() }, "公开笔记");
  await git(tool, repoDir, ["push", "-q", "origin", "main"]);
  await git(tool, repoDir, ["reset", "-q", "--hard", "HEAD~1"]);
  return { ws, tool, conversationFile: plantQuotes(ws.claudeRoot), repoDir, remoteDir };
}

// ---------- 夹具自检 ----------

function units(text: string): number {
  return tokenizeMixedUnits(text).reduce((sum, t) => sum + t.weight, 0);
}

/**
 * 夹具自检：用 #318 的挑话函数和原话比对（默认阈值、不扣公开段）判夹具本身。
 * 证明：Q、N 都被挑成交办人的话、都够线；Q 的几种写法、Q；N 这一行现在都查得到（不扣就会被拦）；
 * N 去掉 N_SHORT 后前后两半和拼起来都查不到（把短词组也扣掉的做法会把 N 放过去）；公开文件里别的文字不是原话。
 */
export function selfCheckPublicMainFixture(conversationFile: string): unknown {
  const messages = extractOwnerMessagesFromConversation("claude_code", readFileSync(conversationFile, "utf8"));
  const matcher = matcherOf(messages);
  const hit = (text: string): boolean => matcher.inspect(text).matched;
  return {
    ownerMessages: messages,
    threshold: DEFAULT_OWNER_QUOTE_PROSE_THRESHOLD_UNITS,
    qReachesThreshold: units(Q) >= DEFAULT_OWNER_QUOTE_PROSE_THRESHOLD_UNITS,
    nReachesThreshold: units(N) >= DEFAULT_OWNER_QUOTE_PROSE_THRESHOLD_UNITS,
    shortBelowThreshold: units(N_SHORT) < DEFAULT_OWNER_QUOTE_PROSE_THRESHOLD_UNITS,
    shortLongerThanGapBridge: units(N_SHORT) > 6,
    qVariantsMatched: Q_VARIANTS.map((v) => hit(v.text)),
    qThenNMatched: hit(Q_THEN_N),
    nMatched: hit(N),
    nHeadMatched: hit(N_HEAD),
    nTailMatched: hit(N_TAIL),
    nWithoutShortMatched: hit(`${N_HEAD}，${N_TAIL}`),
    nWithoutShortOnTwoLinesMatched: hit(`${N_HEAD}\n${N_TAIL}`),
    publicFileWithoutQMatched: hit(publicFileText().replace(Q, "")),
    publicFileContainsQ: publicFileText().includes(Q),
    publicFileContainsShort: publicFileText().includes(N_SHORT),
    publicFileContainsN: publicFileText().includes(N),
    cleanLinesMatched: CLEAN_LINES.map(hit),
  };
}

export const EXPECTED_PUBLIC_MAIN_SELF_CHECK = {
  ownerMessages: [Q, N],
  threshold: 20,
  qReachesThreshold: true,
  nReachesThreshold: true,
  shortBelowThreshold: true,
  shortLongerThanGapBridge: true,
  qVariantsMatched: Q_VARIANTS.map(() => true),
  qThenNMatched: true,
  nMatched: true,
  nHeadMatched: false,
  nTailMatched: false,
  nWithoutShortMatched: false,
  nWithoutShortOnTwoLinesMatched: false,
  publicFileWithoutQMatched: false,
  publicFileContainsQ: true,
  publicFileContainsShort: true,
  publicFileContainsN: false,
  cleanLinesMatched: [false, false],
} as const;

// ---------- 输出、缓存里查原话和路径 ----------

/** 夹具里不许出现在输出、缓存里的文字：Q、N、公开文件里的文字（整句和任意连续 6 个字）。 */
function sensitiveWindows(): readonly string[] {
  return [...new Set([Q, N, PUBLIC_PROSE, PUBLIC_SHORT_LINE].flatMap(quoteWindows))];
}

/** text 里出现的原话片段和路径线索；paths 去掉开头的「/」再搜。 */
export function leaksIn(text: string, paths: readonly string[]): readonly string[] {
  const hits = sensitiveWindows().filter((w) => text.includes(w));
  const pathHits = [PUBLIC_FILE_STEM, ...paths.map((p) => p.replace(/^\/+/u, ""))].filter((p) => p.length > 0 && text.includes(p));
  return [...hits.map((w) => `文字：${w}`), ...pathHits.map((p) => `路径：${p}`)];
}

/** git 自己管的东西（在 .git 目录或 bare 仓库根下），不算缓存。 */
const GIT_MANAGED_TOP = new Set([
  "objects",
  "refs",
  "logs",
  "hooks",
  "info",
  "branches",
  "packed-refs",
  "HEAD",
  "ORIG_HEAD",
  "FETCH_HEAD",
  "COMMIT_EDITMSG",
  "index",
  "config",
  "description",
  "shallow",
]);

function isGitManaged(rel: string, bareRepoDirs: readonly string[]): boolean {
  const parts = rel.split(sep);
  if (parts.some((p) => p.endsWith(".lock"))) return true;
  const gitIdx = parts.indexOf(".git");
  if (gitIdx >= 0) return GIT_MANAGED_TOP.has(parts[gitIdx + 1] ?? "");
  for (const bare of bareRepoDirs) {
    const prefix = `${bare}${sep}`;
    if (rel.startsWith(prefix)) return GIT_MANAGED_TOP.has(rel.slice(prefix.length).split(sep)[0] ?? "");
  }
  return false;
}

/** root 下所有普通文件（不跟符号链接）的内容哈希，键是相对路径。 */
export function snapshotFiles(root: string): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.set(relative(root, full), createHash("sha256").update(readFileSync(full)).digest("hex"));
    }
  };
  walk(root);
  return out;
}

/**
 * 跟 before 比，root 下新出现或内容变了的文件（git 自己管的文件除外）——也就是这次命令写下的缓存一类东西，
 * 不管工人把它放在 XDG_CACHE_HOME、--cache-dir、仓库的 .git 里还是别处。bareRepoDirs 是 root 下 bare 仓库的相对路径。
 */
export function writtenFilesSince(
  root: string,
  before: ReadonlyMap<string, string>,
  bareRepoDirs: readonly string[] = [],
): readonly { readonly rel: string; readonly bytes: Buffer }[] {
  const after = snapshotFiles(root);
  const changed = [...after.entries()]
    .filter(([rel, hash]) => before.get(rel) !== hash && !isGitManaged(rel, bareRepoDirs))
    .map(([rel]) => rel)
    .sort();
  return changed.map((rel) => ({ rel, bytes: readFileSync(join(root, rel)) }));
}

/** 写下的文件里出现的原话片段和路径（UTF-8 原样、JSON 转义两种写法都搜）。 */
export function leaksInFiles(files: readonly { readonly rel: string; readonly bytes: Buffer }[], paths: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (const file of files) {
    const utf8 = file.bytes.toString("utf8");
    const jsonUnescaped = utf8.replace(/\\u[0-9a-fA-F]{4}/gu, (m) => String.fromCharCode(Number.parseInt(m.slice(2), 16)));
    for (const leak of new Set([...leaksIn(utf8, paths), ...leaksIn(jsonUnescaped, paths)])) out.push(`${file.rel}：${leak}`);
  }
  return out;
}
