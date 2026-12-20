// #775 验收预写（决定第 106 条）：本机 git 替身推往私有仓库时跳过私人词检查，密钥和交办人原话照查；
// 推往公开仓库照旧拦私人词，gh 替身发文字照旧；判断不了目标是不是私有仓库时照旧拦。
//
// 只测外面看得到的：经替身 `git push` 的退出码、远端裸仓库的引用有没有变、输出里点出的规则；
// gh 替身的退出码、输出，以及假 gh 有没有收到那条发文字的命令。
// 远端怎么摆（GitHub 样子的网址 + 假 ssh 推进本地裸仓库）、假 gh 认哪些调用，见 private-repo-test-fixture.ts。
//
// 第 4 条（变异）：第 3 条那组每条都推一个带私人词的提交，要求被拦且输出点出私人词规则；
// 把「查不到就拦」改成「查不到就放」，这次推送就会推上去，这组测试变红。
// 第 3 条那组里「命令失败、查不到仓库、没有 gh、远端不是 GitHub」几条还先推一个干净提交当对照：查不清可见性时
// 干净提交照旧推得上去（其余几条只推带私人词的那次，省时间）。
// 「一直不返回」那条：e2e 每条限时 20 秒、不许单独加长，所以只等 12 秒——到点没结束就杀掉，只要求远端没被更新、
// 替身没以 0 退出；替身自己的超时定多长不卡（超时比 12 秒长时这一条测不出「查不到就放」，由同组其余几条兜住）。
// 第 5 条只看 docs/push-guard.md 提到私有仓库、也提到扫描范围（新增行 / 整份文件），不卡措辞。
// 「照拦」「照旧」类的测试功能没做时也过；第 1 条放行那几条和第 5 条现在红。
import { mkdir, readFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildFakeGitHubToken, runRealGit, spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { QUOTE, plantOwnerQuoteHome } from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { OUTBOUND_GH_SCRIPT } from "../outbound-github/outbound-gh-test-fixture.ts";
import {
  OTHER_HOST_URL,
  PRIVATE_REPO,
  PRIVATE_RULE_RE,
  PRIVATE_SCP_URL,
  PRIVATE_SSH_URL,
  PRIVATE_WORD,
  PUBLIC_SCP_URL,
  createPrivateRepoFixture,
  type FakeGhMode,
  type PrivateRepoFixture,
  type RunResult,
} from "./private-repo-test-fixture.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const PUSH_MAIN = ["push", "origin", "main"] as const;

let p: PrivateRepoFixture;

beforeEach(async () => {
  p = await createPrivateRepoFixture();
});

afterEach(async () => {
  await p.fx.cleanup();
});

function output(res: RunResult): string {
  return `${res.stderr}\n${res.stdout}`;
}

async function explain(...results: readonly RunResult[]): Promise<string> {
  return `${results.map(output).join("\n----\n")}\n---- 假 gh 收到的调用 ----\n${await p.ghCalls()}`;
}

interface Blocked {
  readonly blocked: boolean;
  readonly remote: string | null;
  readonly privateRule: boolean;
}

async function blockedOutcome(res: RunResult, bare: string): Promise<Blocked> {
  return { blocked: res.code !== 0, remote: await p.headOf(bare), privateRule: PRIVATE_RULE_RE.test(output(res)) };
}

/** 推一个新增行带私人词的提交，要求被拦、点出私人词规则；withClean 时先推一个干净提交当对照（应推上去）。 */
async function cleanThenPrivateWord(params: {
  readonly args: readonly string[];
  readonly bare: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly withClean?: boolean;
}): Promise<{ readonly actual: unknown; readonly expected: unknown; readonly why: string }> {
  const withClean = params.withClean ?? true;
  const before = withClean ? await p.commit({ "ops-notes.md": "例行记录\n" }, "例行记录") : await p.headOf(params.bare);
  const clean = withClean ? await p.push(params.args, params.env) : null;
  const cleanRemote = withClean ? await p.headOf(params.bare) : before;
  await p.commit({ "ops-notes.md": `例行记录\n巡检机器：${PRIVATE_WORD}\n` }, "记巡检机器");
  const dirty = await p.push(params.args, params.env);
  return {
    actual: { clean: { code: clean?.code ?? 0, remote: cleanRemote }, privateWord: await blockedOutcome(dirty, params.bare) },
    expected: { clean: { code: 0, remote: before }, privateWord: { blocked: true, remote: before, privateRule: true } },
    why: await explain(...(clean === null ? [] : [clean]), dirty),
  };
}

const PRIVATE_TARGETS: ReadonlyArray<{ readonly label: string; readonly sshForm: boolean; readonly args: readonly string[] }> = [
  { label: "按远端名 origin 推，网址是 git@github.com:账号/仓库.git", sshForm: false, args: PUSH_MAIN },
  { label: "按远端名 origin 推，网址是 ssh://git@github.com/账号/仓库.git", sshForm: true, args: PUSH_MAIN },
  { label: "不按远端名、直接写私有仓库网址", sshForm: false, args: ["push", PRIVATE_SCP_URL, "main"] },
];

it.each(PRIVATE_TARGETS)("第 1 条：推往私有仓库（$label），新增行和提交说明都带私人词——不拦，推上去", async (target) => {
  if (target.sshForm) await p.fx.gitLocal(["remote", "set-url", "origin", PRIVATE_SSH_URL]);
  const sha = await p.commit({ "ops-notes.md": `巡检机器：${PRIVATE_WORD}\n` }, `记巡检机器\n\n今天换到 ${PRIVATE_WORD}`);
  const res = await p.push(target.args);
  expect({ code: res.code, remote: await p.headOf(p.privateBare) }, await explain(res)).toEqual({ code: 0, remote: sha });
});

it("第 1 条：私有仓库里一份文件早就记着私人词、这次没改那一行，只在同一文件别处加干净的行——不拦，推上去", async () => {
  const oldLines = [...Array(40).keys()].map((i) => `第 ${String(i + 1)} 条：例行记录`);
  oldLines[20] = `值班机器：${PRIVATE_WORD}`;
  await p.commit({ "runbook.md": `${oldLines.join("\n")}\n` }, "运维手册");
  await runRealGit(p.fx.realGitPath, p.fx.localRepo, ["push", "-q", "origin", "main"], p.fx.baseEnv);
  const sha = await p.commit({ "runbook.md": `${[...oldLines, "新增：周五换证书", "新增：周六停机维护"].join("\n")}\n` }, "补两条维护记录");
  const res = await p.push(PUSH_MAIN);
  expect({ code: res.code, remote: await p.headOf(p.privateBare) }, await explain(res)).toEqual({ code: 0, remote: sha });
});

it("第 1 条（现在就过）：推往私有仓库，提交里带密钥（另一份文件带私人词）——照拦，点出默认密钥规则", async () => {
  const before = await p.headOf(p.privateBare);
  await p.commit({ "deploy.env": `TOKEN=${buildFakeGitHubToken()}\n`, "ops-notes.md": `巡检机器：${PRIVATE_WORD}\n` }, "部署配置");
  const res = await p.push(PUSH_MAIN);
  const text = output(res);
  expect(
    { blocked: res.code !== 0, remote: await p.headOf(p.privateBare), secretRule: text.includes("github-pat") && text.includes("默认密钥规则") },
    await explain(res),
  ).toEqual({ blocked: true, remote: before, secretRule: true });
});

it("第 1 条（现在就过）：推往私有仓库，提交里带交办人原话（另一份文件带私人词）——照拦，点出交办人原话", async () => {
  const homeDir = p.fx.baseEnv["HOME"];
  if (homeDir === undefined) throw new Error("git 推送夹具没给 HOME");
  const home = plantOwnerQuoteHome({ tempDir: p.fx.tempDir, homeDir });
  const before = await p.headOf(p.privateBare);
  await p.commit({ "notes.md": `需求：${QUOTE.fileLine}\n`, "ops-notes.md": `巡检机器：${PRIVATE_WORD}\n` }, "记需求");
  const res = await p.push(PUSH_MAIN, { ...p.env, ...home.env });
  expect(
    { blocked: res.code !== 0, remote: await p.headOf(p.privateBare), ownerQuote: output(res).includes("交办人原话") },
    await explain(res),
  ).toEqual({ blocked: true, remote: before, ownerQuote: true });
});

const PUBLIC_TARGETS: ReadonlyArray<{ readonly label: string; readonly args: readonly string[] }> = [
  { label: "按远端名 pub 推（origin 是私有仓库）", args: ["push", "pub", "main"] },
  { label: "不按远端名、直接写公开仓库网址", args: ["push", PUBLIC_SCP_URL, "main"] },
];

it.each(PUBLIC_TARGETS)("第 2 条（现在就过）：推往公开仓库（$label）带私人词——照拦，点出私人词规则；对照：干净提交推得上去", async (target) => {
  const r = await cleanThenPrivateWord({ args: target.args, bare: p.publicBare });
  expect(r.actual, r.why).toEqual(r.expected);
});

it("第 2 条（现在就过）：gh 替身照旧——往私有仓库发带私人词的评论照拦、不交给真 gh；对照：干净评论照常交给真 gh", async () => {
  const shimDir = join(p.fx.tempDir, "gh-shim-bin");
  await mkdir(shimDir);
  const ghShim = join(shimDir, "gh");
  await writeExecutableScript(ghShim, `#!/usr/bin/env bash\nexec env ORCA_BOARD_GH_SHIM="$0" "${process.execPath}" "${OUTBOUND_GH_SCRIPT}" "$@"\n`);
  const env = { ...p.env, PATH: [shimDir, p.fakeGhDir, p.fx.toolBinDir].join(delimiter) };
  const run = (args: readonly string[]): Promise<RunResult> => spawnCommand({ bin: ghShim, args, cwd: p.fx.localRepo, env });
  const forwarded = async (): Promise<number> => (await p.ghCalls()).split("\n").filter((l) => l.includes('"issue","comment"')).length;

  const clean = await run(["issue", "comment", "5", "-R", PRIVATE_REPO, "--body", "例行记录已更新"]);
  const afterClean = await forwarded();
  const byRepoFlag = await run(["issue", "comment", "5", "-R", PRIVATE_REPO, "--body", `巡检机器：${PRIVATE_WORD}`]);
  const byCwdRemote = await run(["issue", "comment", "5", "--body", `巡检机器：${PRIVATE_WORD}`]);
  const ruleOf = (res: RunResult): boolean => PRIVATE_RULE_RE.test(output(res));
  expect(
    {
      clean: { code: clean.code, forwarded: afterClean },
      byRepoFlag: { blocked: byRepoFlag.code !== 0, privateRule: ruleOf(byRepoFlag) },
      byCwdRemote: { blocked: byCwdRemote.code !== 0, privateRule: ruleOf(byCwdRemote) },
      forwardedAfterBlocked: (await forwarded()) - afterClean,
    },
    await explain(clean, byRepoFlag, byCwdRemote),
  ).toEqual({
    clean: { code: 0, forwarded: 1 },
    byRepoFlag: { blocked: true, privateRule: true },
    byCwdRemote: { blocked: true, privateRule: true },
    forwardedAfterBlocked: 0,
  });
});

const UNDETERMINABLE: ReadonlyArray<{ readonly label: string; readonly mode: FakeGhMode; readonly withClean: boolean }> = [
  { label: "假 gh 退出码非 0；对照：干净提交推得上去", mode: "exit-nonzero", withClean: true },
  { label: "假 gh 报连不上网", mode: "network-error", withClean: false },
  { label: "假 gh 吐乱码", mode: "garbage", withClean: false },
  { label: "假 gh 什么都不吐", mode: "empty", withClean: false },
  { label: "假 gh 的回答里没有可见性", mode: "no-visibility", withClean: false },
  { label: "假 gh 回了认不出的可见性", mode: "odd-visibility", withClean: false },
];

it.each(UNDETERMINABLE)("第 3、4 条：推往私有仓库但查不清可见性（$label）——私人词照拦", async (c) => {
  await p.setGh({ mode: c.mode });
  const r = await cleanThenPrivateWord({ args: PUSH_MAIN, bare: p.privateBare, withClean: c.withClean });
  expect(r.actual, r.why).toEqual(r.expected);
});

it("第 3、4 条：假 gh 查不到这个仓库（报找不到）——私人词照拦；对照：干净提交推得上去", async () => {
  await p.setGh({ visibility: {} });
  const r = await cleanThenPrivateWord({ args: PUSH_MAIN, bare: p.privateBare });
  expect(r.actual, r.why).toEqual(r.expected);
});

it("第 3、4 条：本机没有 gh（ORCA_BOARD_REAL_GH 没设、PATH 里也没有 gh）——私人词照拦；对照：干净提交推得上去", async () => {
  const env = { ...p.env, PATH: [p.fx.shimDir, p.fx.toolBinDir].join(delimiter), ORCA_BOARD_REAL_GH: undefined };
  const r = await cleanThenPrivateWord({ args: PUSH_MAIN, bare: p.privateBare, env });
  expect(r.actual, r.why).toEqual(r.expected);
});

it.each([
  { label: "别家主机上同名的仓库", url: OTHER_HOST_URL },
  { label: "本地裸仓库路径", url: "" },
])("第 3、4 条：远端不是 GitHub（$label）——私人词照拦；对照：干净提交推得上去", async (c) => {
  await p.fx.gitLocal(["remote", "set-url", "origin", c.url === "" ? p.privateBare : c.url]);
  const r = await cleanThenPrivateWord({ args: PUSH_MAIN, bare: p.privateBare });
  expect(r.actual, r.why).toEqual(r.expected);
});

it("第 3、4 条：假 gh 一直不返回——带私人词的提交推不上去（12 秒内没结束的杀掉，只看远端没被更新、没以 0 退出）", async () => {
  await p.setGh({ mode: "hang" });
  const before = await p.headOf(p.privateBare);
  await p.commit({ "ops-notes.md": `巡检机器：${PRIVATE_WORD}\n` }, "记巡检机器");
  const res = await p.pushWithDeadline(PUSH_MAIN, 12_000);
  expect(
    { remote: await p.headOf(p.privateBare), exitedZero: res.finished && res.code === 0 },
    `${res.finished ? "推送已结束" : "12 秒内没结束，已杀掉"}\n${await explain(res)}`,
  ).toEqual({ remote: before, exitedZero: false });
});

it("第 5 条：docs/push-guard.md 写了推往私有仓库的规矩，也写了扫描范围（只扫新增行还是整份文件）", async () => {
  const doc = await readFile(join(REPO_ROOT, "docs", "push-guard.md"), "utf8");
  expect({
    privateRepo: /私有仓库/u.test(doc),
    scanScope: /新增行|新加的行|新增的行|整份文件|整个文件/u.test(doc),
  }).toEqual({ privateRepo: true, scanScope: true });
});
