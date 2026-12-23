// #1360 验收预写：git 替身里「查原话」那块用到才装载，该查的照旧全查。
//
// 全走真安装出来的启动文件和快照。对话、原话是编的，远端是临时目录里的本地裸仓库。
// 第 1 条功能没做时是红的；其余是「改完别弄丢」的钉子，现在就过。
// 直接 `git push origin <分支>` 带原话被拦，由 install-shims.owner-quote.e2e.test.ts 守着，这里不重写。
// 被替身直接拦下的写法（受禁的全局参数、环境变量、子命令）由 git-push.*bypass*、git-push.workflows 那几份守着。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { QUOTE, readPassCode } from "../owner-quote/owner-quote-shim-test-fixture.ts";
import {
  PLANTED_LOAD_ERROR,
  QUOTE_LOOKUP_EDITS,
  createPushCheckFixture,
  type EditedSnapshot,
  type PushCheckFixture,
  type RunResult,
} from "./push-check-loading-test-fixture.ts";

let push: PushCheckFixture;
let snapshots: Readonly<Record<keyof typeof QUOTE_LOOKUP_EDITS, EditedSnapshot>>;

beforeAll(async () => {
  push = await createPushCheckFixture();
  const [throwing, missing, harmless] = await Promise.all([
    push.editQuoteLookup("throwing", QUOTE_LOOKUP_EDITS.throwing),
    push.editQuoteLookup("missing", QUOTE_LOOKUP_EDITS.missing),
    push.editQuoteLookup("harmless", QUOTE_LOOKUP_EDITS.harmless),
  ]);
  snapshots = { throwing, missing, harmless };
  await push.runGit(push.fx.realGitPath, ["config", "alias.up", "push"]);
  await push.fx.commitLocal("second.txt", "第二次提交\n", "second commit");
  await writeFile(join(push.fx.localRepo, "README.md"), "改过的一行\n", "utf8");
});

afterAll(async () => {
  await push.fx.cleanup();
});

/** 报错说得出是「查原话」那块装不上：带着原始报错或缺的文件名，或者用中文点明了。 */
function namesLoadFailure(res: RunResult, snapshot: EditedSnapshot): boolean {
  return (
    res.stderr.includes(PLANTED_LOAD_ERROR) ||
    snapshot.editedFiles.some((file) => res.stderr.includes(file)) ||
    /已拦下 git push[^\n]*(?:原话|装载|加载)/u.test(res.stderr)
  );
}

it("第 1 条：「查原话」那块一装载就报错时，status、diff、log、rev-parse --path-format 的退出码和输出照样跟真 git 一样", async () => {
  for (const args of [
    ["status", "--short"],
    ["diff"],
    ["log"],
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
  ]) {
    const label = `git ${args.join(" ")}`;
    const real = await push.runGit(push.fx.realGitPath, args);
    expect(real.stdout, `${label}：夹具里真 git 应有输出`).not.toBe("");
    expect(await push.runGit(snapshots.throwing.gitShim, args), label).toEqual(real);
  }
});

it.each([
  { form: "仓库里配的别名", branch: "by-alias", before: ["up"] },
  { form: "带允许的 -c", branch: "by-config", before: ["-c", "core.quotepath=false", "push"] },
  { form: "-C <目录>", branch: "by-chdir", before: ["-C", "local-repo", "push"], fromParent: true },
  { form: "带着放行的那个 git 配置环境变量", branch: "by-env", before: ["push"], env: { GIT_CONFIG_PARAMETERS: "'safe.bareRepository=explicit'" } },
])("第 2 条：用「$form」推送带原话的提交，照样查出原话、拦下，远端收不到", async ({ branch, before, fromParent, env }) => {
  const sha = await push.commitOnMain(`${branch}\n\n按要求：${QUOTE.commitMsg}。`);
  const res = await push.runGit(push.intact.gitShim, [...before, "origin", `${sha}:refs/heads/${branch}`], {
    ...(fromParent === true ? { cwd: push.fx.tempDir } : {}),
    ...(env !== undefined ? { env } : {}),
  });
  expect(res.code).not.toBe(0);
  // 只有真查出原话才会打印放行码，借它确认不是因为别的原因没推成
  expect(readPassCode(res.stderr)).not.toBe("");
  expect(await push.remoteBranch(branch)).toBe("");
});

it.each([
  { state: "一装载就报错", kind: "throwing" },
  { state: "文件没了", kind: "missing" },
] as const)("第 3 条：完整性校验过得去、「查原话」那块「$state」时，干净的提交也不许推，说得出原因", async ({ kind }) => {
  const sha = await push.commitOnMain(`clean ${kind}`);
  const res = await push.runGit(snapshots[kind].gitShim, ["push", "origin", `${sha}:refs/heads/${kind}`]);
  expect(res.code).not.toBe(0);
  expect(await push.remoteBranch(kind)).toBe("");
  expect(res.stderr, "应是装载时拦下的，不是完整性校验先拦的").not.toContain("完整性");
  expect(namesLoadFailure(res, snapshots[kind]), res.stderr).toBe(true);
});

it("第 3 条（对照）：同一块只多一行注释、同样重新算过摘要，干净的提交推得上去", async () => {
  const sha = await push.commitOnMain("clean harmless");
  const res = await push.runGit(snapshots.harmless.gitShim, ["push", "origin", `${sha}:refs/heads/harmless`]);
  expect(res.code, res.stderr).toBe(0);
  expect(await push.remoteBranch("harmless")).toBe(sha);
});

it("第 4 条：直接从自带的推送钩子进来，带原话的提交照样查出原话、拦下", async () => {
  const quoted = await push.runHook(push.intact, await push.commitOnMain(`hook\n\n${QUOTE.commitMsg}`), "hook-quote");
  expect(quoted.code).not.toBe(0);
  expect(readPassCode(quoted.stderr)).not.toBe("");
});

it("第 4 条（对照）：直接从自带的推送钩子进来，干净的提交放行", async () => {
  const clean = await push.runHook(push.intact, await push.commitOnMain("clean hook"), "hook-clean");
  expect(clean.code, clean.stderr).toBe(0);
});

it("第 4 条：直接从自带的推送钩子进来，「查原话」那块一装载就报错时，干净的提交也拦下，说得出原因", async () => {
  const res = await push.runHook(snapshots.throwing, await push.commitOnMain("clean broken hook"), "hook-broken");
  expect(res.code).not.toBe(0);
  expect(res.stderr, "应是装载时拦下的，不是完整性校验先拦的").not.toContain("完整性");
  expect(namesLoadFailure(res, snapshots.throwing), res.stderr).toBe(true);
});
