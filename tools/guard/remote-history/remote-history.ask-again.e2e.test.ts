// 问远端没问出来时再问一次：验收测试没覆盖的几种情形（主干不叫 main、问了几次、怎么认远端是空的、报错洗得干不干净）。
// 仓库都在临时目录里；要看报错的用假 ssh 照念一段话，不连网。登录名、口令、主机名全是编的。
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { extractPrePushAddedTexts, extractPrePushFiles, resolveNonShimGitBinary } from "@orca-board/leak-scan";
import { formatFullHistoryNotice } from "../scan/virtual-scan.ts";

const ZERO_SHA = "0".repeat(40);

let tempDir: string;
let remote: string;
let local: string;
let trace: string;
let env: Readonly<Record<string, string | undefined>>;
let gitBin: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "orca-ask-again-"));
  env = { PATH: process.env["PATH"], HOME: tempDir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  gitBin = resolveNonShimGitBinary("git", env);
  trace = join(tempDir, "trace");
  remote = join(tempDir, "remote.git");
  local = join(tempDir, "local");
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(tempDir, { recursive: true, force: true });
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync(gitBin, args, { cwd, env, encoding: "utf8" }).trim();
}

function commit(message: string, parents: readonly string[] = ["HEAD"]): string {
  const identity = ["-c", "user.name=T", "-c", "user.email=t@example.invalid"];
  return git(local, [...identity, "commit-tree", "HEAD^{tree}", ...parents.flatMap((parent) => ["-p", parent]), "-m", message]);
}

/** 远端主干叫 trunk，有一个提交；本地在它上面多一个没推过的提交。返回那个新提交。 */
function setUp(trunk: string): string {
  git(tempDir, ["init", "-q", "--bare", "-b", trunk, remote]);
  git(tempDir, ["init", "-q", "-b", trunk, local]);
  for (const [key, value] of [["maintenance.auto", "false"], ["gc.auto", "0"]] as const) git(local, ["config", key, value]);
  git(local, ["remote", "add", "origin", remote]);
  git(local, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "first"]);
  git(local, ["push", "-q", "origin", trunk]);
  const fresh = commit("fresh");
  git(local, ["update-ref", "HEAD", fresh]);
  return fresh;
}

/** 一条远端没有、也没有共同历史的跟踪分支：拿全部去问就会报错。 */
function plantOrphan(): void {
  git(local, ["update-ref", "refs/remotes/origin/old-pages", commit("orphan", [])]);
}

interface Outcome {
  readonly scanned: readonly string[] | string;
  readonly reasons: readonly string[];
  readonly notice: string;
}

async function checkPush(url: string = remote): Promise<Outcome> {
  const localSha = git(local, ["rev-parse", "HEAD"]);
  const reasons: string[] = [];
  let notice = "";
  const push = {
    updates: [{ localRef: "refs/heads/topic", localSha, remoteRef: "refs/heads/topic", remoteSha: ZERO_SHA }],
    remoteName: "origin",
    remoteUrl: url,
    gitBin,
    cwd: local,
    env: { ...env, GIT_TRACE2_EVENT: trace },
  };
  const files = await extractPrePushFiles({
    ...push,
    onFullHistory: (reason, cause) => {
      reasons.push(reason);
      notice += formatFullHistoryNotice(reason, cause);
    },
  });
  if (!files.ok) throw new Error(files.message);
  const added = await extractPrePushAddedTexts(push);
  return { scanned: added.ok ? added.commits.map((item) => item.sha) : added.message, reasons, notice };
}

/** git 真的去问了远端几次：negotiate 是问提交，list 是列分支。 */
function countAsks(): { readonly negotiate: number; readonly list: number } {
  const starts = readFileSync(trace, "utf8").split("\n").filter((line) => line.includes('"event":"start"'));
  return {
    negotiate: starts.filter((line) => line.includes('"--negotiate-only"')).length,
    list: starts.filter((line) => line.includes('"ls-remote"') && !line.includes('"--get-url"')).length,
  };
}

it.each([
  { label: "叫 develop，本地记着远端的 HEAD", trunk: "develop", hasHead: true },
  { label: "叫 master，本地没记远端的 HEAD", trunk: "master", hasHead: false },
])("远端主干不叫 main（$label），旁边有孤儿跟踪分支：再问一次就答得出，只查新加的提交", async ({ trunk, hasHead }) => {
  const fresh = setUp(trunk);
  if (hasHead) git(local, ["remote", "set-head", "origin", trunk]);
  plantOrphan();
  expect(await checkPush()).toEqual({ scanned: [fresh], reasons: [], notice: "" });
  expect(countAsks()).toEqual({ negotiate: 2, list: 0 });
});

it("本地记的远端 HEAD 指着早没了的分支：改拿 main 问", async () => {
  const fresh = setUp("main");
  git(local, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone"]);
  plantOrphan();
  expect(await checkPush()).toEqual({ scanned: [fresh], reasons: [], notice: "" });
});

it("找不到主干：不猜，查全部历史，说的是 git 的真报错", async () => {
  setUp("trunk");
  plantOrphan();
  const { scanned, reasons, notice } = await checkPush();
  expect({ count: scanned.length, reasons, asks: countAsks() }).toEqual({ count: 2, reasons: ["unaskable"], asks: { negotiate: 1, list: 1 } });
  expect(notice).toContain("git 报错：fatal: expected 'acknowledgments', received 'packfile'");
});

it("第一次就问得出来：只问一次", async () => {
  const fresh = setUp("main");
  expect(await checkPush()).toEqual({ scanned: [fresh], reasons: [], notice: "" });
  expect(countAsks()).toEqual({ negotiate: 1, list: 0 });
});

it("远端一条分支都列不出来，才说没有共同历史", async () => {
  setUp("main");
  const empty = join(tempDir, "empty.git");
  git(tempDir, ["init", "-q", "--bare", empty]);
  git(local, ["remote", "set-url", "origin", empty]);
  expect((await checkPush(empty)).reasons).toEqual(["nothing_shared"]);
  expect(countAsks()).toEqual({ negotiate: 2, list: 1 });
});

/** 换成假 ssh：照念 said 就失败退出。 */
function speakOverSsh(url: string, said: string): void {
  const text = join(tempDir, "said");
  const ssh = join(tempDir, "ssh");
  writeFileSync(text, said);
  writeFileSync(ssh, `#!/usr/bin/env bash\ncat '${text}' >&2\necho x >> '${text}.asked'\nexit 255\n`, { mode: 0o755 });
  for (const [key, value] of [["core.sshCommand", ssh], ["ssh.variant", "ssh"], ["remote.origin.url", url]] as const) {
    git(local, ["config", key, value]);
  }
}

const HOST = "git.zq7host.invalid";
const URL_WITH_ALL = `ssh://zq7user%40corp:zq7%2Fpass%0atail7@${HOST}:2222/team/repo.git?token=zq7%21query`;
/** 登录名、口令、查询参数、主机名里编的记号，和看不见的字符：一个都不许打出来。 */
const FORBIDDEN = ["zq7", "tail7", "corp", "\u001B", "\u0007", "\u200B", "\n"];

it.each([
  { label: "单独出现的主机名", said: `ssh: Could not resolve hostname ${HOST}: Name or service not known\n`, keeps: "ssh: Could not resolve hostname ***: Name or service not known" },
  { label: "主机名大小写不同", said: `ssh: connect to host ${HOST.toUpperCase()} port 2222: Connection refused\n`, keeps: "connect to host *** port 2222: Connection refused" },
  { label: "整条网址照抄", said: `cannot reach '${URL_WITH_ALL}': gone\n`, keeps: "cannot reach '***': gone" },
  { label: "换一种换码写法", said: "login %7a%717user%40corp refused\n", keeps: "login *** refused" },
  { label: "解了码单独出现", said: "user zq7user@corp pass zq7/pass and tail7 query zq7!query refused\n", keeps: "refused" },
  { label: "中间夹着看不见的字符和颜色码", said: "pass zq7\u200B/pa\u001B[31mss\u0007 refused\n", keeps: "pass *** refused" },
  { label: "别处的网址", said: "redirected to https://a:zq7other@other.invalid/x?k=zq7 ok\n", keeps: "redirected to *** ok" },
  { label: "远端发来的话", said: "remote: zq7 anything\nPermission denied (publickey).\n", keeps: "Permission denied (publickey)." },
  { label: "长得没边的一行", said: `zq7${"x".repeat(60_000)}\nshort reason\n`, keeps: "short reason" },
])("报错洗干净再打：$label", async ({ said, keeps }) => {
  setUp("main");
  speakOverSsh(URL_WITH_ALL, said);
  const { reasons, notice } = await checkPush(URL_WITH_ALL);
  expect(reasons).toEqual(["unaskable"]);
  expect(notice).toContain(keeps);
  expect(FORBIDDEN.filter((mark) => notice.trimEnd().toLowerCase().includes(mark.toLowerCase()))).toEqual([]);
});

it("报错太长：只打一小段", async () => {
  setUp("main");
  speakOverSsh(URL_WITH_ALL, "很长的报错 ".repeat(200));
  const { notice } = await checkPush(URL_WITH_ALL);
  expect(notice.length).toBeLessThan(320);
  expect(notice).toContain("…");
});

it("第一次就到了时限：不再问第二次", async () => {
  setUp("main");
  const limit = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
  const url = `ssh://${HOST}/repo.git`;
  speakOverSsh(url, "");
  const asked = join(tempDir, "said.asked");
  writeFileSync(join(tempDir, "ssh"), `#!/usr/bin/env bash\necho x >> '${asked}'\nexec sleep 100000\n`, { mode: 0o755 });
  const checked = checkPush(url);
  await vi.waitUntil(() => existsSync(asked), { timeout: 15_000 });
  limit.abort();
  expect((await checked).notice).toContain("等到超时");
  expect({ asks: countAsks(), ssh: readFileSync(asked, "utf8") }).toEqual({ asks: { negotiate: 1, list: 0 }, ssh: "x\n" });
});
