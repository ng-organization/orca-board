import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { checkTreeCommits, describeTreeRefusal, findStrayCommits } from "./work-group-tree-checks.ts";

const [TIP, OLDER, MERGE] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
const INPUT = { machine: "m1", repoPath: "/srv/repo", worktreePath: "/srv/wt/one", branch: "feat/1" };

/** 一个工作目录：分支没换、rebase 合入（只能靠 git cherry 证明）、都推了；`answers` 按 git 子命令改其中几样。 */
function fakeTree(answers: Readonly<Record<string, HerdrExecResult>> = {}) {
  const calls: string[] = [];
  const defaults: Readonly<Record<string, HerdrExecResult>> = {
    gh: fakeHcExecResult({ stdout: JSON.stringify([{ number: 1, state: "MERGED", headRefName: "feat/1", headRefOid: MERGE }]) }),
    "symbolic-ref": fakeHcExecResult({ stdout: "refs/heads/feat/1\n" }),
    "rev-parse": fakeHcExecResult({ stdout: `${TIP}\n` }),
    cherry: fakeHcExecResult({ stdout: `- ${TIP}\n` }),
  };
  const execOnMachine = (params: RemoteExecParams): Promise<HerdrExecResult> => {
    calls.push(params.argv.join(" "));
    const verb = params.argv[0] === "git" ? params.argv[3] ?? "" : params.argv[0] ?? "";
    return Promise.resolve(answers[verb] ?? defaults[verb] ?? fakeHcExecResult());
  };
  return { calls, deps: { client: { execOnMachine } } };
}

describe("checkTreeCommits 三样核对", () => {
  it("分支没换、已合入、都推了 → 通过", async () => {
    expect(await checkTreeCommits(fakeTree().deps, INPUT, true)).toMatchObject({ ok: true, evidence: "git_cherry", localHead: TIP, state: { branch: "feat/1", head: TIP } });
  });

  it.each([
    { when: "现在是别的分支", answers: { "symbolic-ref": fakeHcExecResult({ stdout: "refs/heads/feat/2\n" }) }, kind: "branch_changed", mergeProven: true },
    { when: "没有合入的 PR", answers: { gh: fakeHcExecResult({ stdout: "[]" }), cherry: fakeHcExecResult({ stdout: `+ ${TIP}\n` }) }, kind: "unmerged", mergeProven: false },
    { when: "有内容不在主干里的提交", answers: { cherry: fakeHcExecResult({ stdout: `+ ${TIP}\n` }) }, kind: "unmerged", mergeProven: false },
    { when: "多一个没推的合并提交", answers: { "rev-list": fakeHcExecResult({ stdout: `${MERGE} ${TIP} ${OLDER}\n` }) }, kind: "unpushed", mergeProven: true },
    { when: "游离、提交不在主干里", answers: { "symbolic-ref": fakeHcExecResult({ code: 1 }), "rev-list": fakeHcExecResult({ stdout: `${MERGE} ${TIP}\n` }) }, kind: "detached", mergeProven: true },
    { when: "读不出现在的分支", answers: { "symbolic-ref": fakeHcExecResult({ code: 128, stderr: "boom" }) }, kind: "unknown", mergeProven: true },
    { when: "HEAD 指向的不是本地分支", answers: { "symbolic-ref": fakeHcExecResult({ stdout: "\n" }) }, kind: "unknown", mergeProven: true },
    { when: "问推没推超时", answers: { "rev-list": fakeHcExecResult({ code: null, timedOut: true }) }, kind: "unknown", mergeProven: true },
    { when: "推没推的回答被截断", answers: { "rev-list": { ...fakeHcExecResult(), truncated: true } }, kind: "unknown", mergeProven: true },
    { when: "问不到 GitHub", answers: { gh: fakeHcExecResult({ code: 1, stderr: "offline" }) }, kind: "unknown", mergeProven: false },
  ])("$when → 不通过，算 $kind", async ({ answers, kind, mergeProven }) => {
    expect(await checkTreeCommits(fakeTree(answers).deps, INPUT, true)).toMatchObject({ ok: false, kind, mergeProven });
  });

  it("游离、提交在主干里 → 通过；登记的分支照样要核推没推", async () => {
    const { deps, calls } = fakeTree({ "symbolic-ref": fakeHcExecResult({ code: 1 }) });
    expect(await checkTreeCommits(deps, INPUT, true)).toMatchObject({ ok: true, state: { branch: null, head: TIP } });
    expect(calls).toContain(`git -C /srv/repo rev-list --parents ${TIP} --not --remotes --`);
  });

  it("目录已经没了：不问目录，但登记的分支有没推的提交还是不通过", async () => {
    const { deps, calls } = fakeTree({ "rev-list": fakeHcExecResult({ stdout: `${MERGE} ${TIP}\n` }) });
    expect(await checkTreeCommits(deps, INPUT, false)).toMatchObject({ ok: false, kind: "unpushed", state: null });
    expect(calls.filter((call) => call.includes("/srv/wt/one"))).toEqual([]);
  });

  it("没开 allowCherryWithoutPr 时，没有 PR、比内容全过也照旧留着（no_merged_pr）", async () => {
    const { deps } = fakeTree({ gh: fakeHcExecResult({ stdout: "[]" }), "rev-list": fakeHcExecResult({ stdout: `${TIP}\n` }) });
    expect(await checkTreeCommits(deps, INPUT, true)).toMatchObject({ ok: false, kind: "unmerged", reason: "no_merged_pr", mergeProven: false });
    expect(await checkTreeCommits(deps, { ...INPUT, allowCherryWithoutPr: true }, true)).toMatchObject({ ok: true, evidence: "git_cherry" });
  });

  it.each([
    { when: "内容不在主干里", answers: { cherry: fakeHcExecResult({ stdout: `+ ${TIP}\n` }) } },
    { when: "比内容的命令失败（仓库没有 origin/main）", answers: { cherry: fakeHcExecResult({ code: 128, stderr: "unknown revision" }), "rev-list": fakeHcExecResult({ code: 128, stderr: "unknown revision" }) } },
    { when: "比内容的输出被截断", answers: { cherry: { ...fakeHcExecResult({ stdout: `- ${TIP}\n` }), truncated: true } } },
  ])("没开 allowCherryWithoutPr、没有 PR，$when → 照旧算没合入，不算没查成", async ({ answers }) => {
    const { deps } = fakeTree({ gh: fakeHcExecResult({ stdout: "[]" }), ...answers });
    expect(await checkTreeCommits(deps, INPUT, true)).toMatchObject({ ok: false, kind: "unmerged", reason: "no_merged_pr", mergeProven: false });
  });

  it("带主干里没有内容的合并提交（git rev-list 有但 git cherry 未标 -）→ 算 unmerged", async () => {
    const { deps } = fakeTree({
      gh: fakeHcExecResult({ stdout: "[]" }),
      "rev-list": fakeHcExecResult({ stdout: `${MERGE}\n${TIP}\n` }),
      cherry: fakeHcExecResult({ stdout: `- ${TIP}\n` }),
    });
    expect(await checkTreeCommits(deps, { ...INPUT, allowCherryWithoutPr: true }, true)).toMatchObject({ ok: false, kind: "unmerged", reason: "unmerged_commits", mergeProven: false });
  });

  it("git cherry 或 git rev-list 输出被截断 → 算 unknown（cherry_check_failed）", async () => {
    const cherryTruncated = fakeTree({
      gh: fakeHcExecResult({ stdout: "[]" }),
      cherry: { ...fakeHcExecResult({ stdout: `- ${TIP}\n` }), truncated: true },
    });
    expect(await checkTreeCommits(cherryTruncated.deps, { ...INPUT, allowCherryWithoutPr: true }, true)).toMatchObject({ ok: false, kind: "unknown", reason: "cherry_check_failed", mergeProven: false });

    const revListTruncated = fakeTree({
      gh: fakeHcExecResult({ stdout: "[]" }),
      "rev-list": { ...fakeHcExecResult({ stdout: `${TIP}\n` }), truncated: true },
    });
    expect(await checkTreeCommits(revListTruncated.deps, { ...INPUT, allowCherryWithoutPr: true }, true)).toMatchObject({ ok: false, kind: "unknown", reason: "cherry_check_failed", mergeProven: false });
  });
});

describe("findStrayCommits", () => {
  const find = (answers: Readonly<Record<string, HerdrExecResult>>) =>
    findStrayCommits(fakeTree(answers).deps, { machine: "m1", dir: "/srv/repo", from: ["HEAD"], savedIn: ["--remotes"] });

  it("内容都在主干里的不算；有一个不在就列出最前面那个", async () => {
    const rows = fakeHcExecResult({ stdout: `${TIP} ${OLDER}\n${OLDER} ${MERGE}\n` });
    expect(await find({ "rev-list": rows, cherry: fakeHcExecResult({ stdout: `- ${OLDER}\n- ${TIP}\n` }) })).toEqual({ ok: true, tips: [] });
    expect(await find({ "rev-list": rows, cherry: fakeHcExecResult({ stdout: `+ ${OLDER}\n- ${TIP}\n` }) })).toEqual({ ok: true, tips: [TIP] });
  });

  it("主干比不了 → 查不出来", async () => {
    expect(await find({ "rev-list": fakeHcExecResult({ stdout: `${TIP}\n` }), cherry: fakeHcExecResult({ code: 128, stderr: "unknown commit" }) })).toMatchObject({ ok: false });
  });
});

it("没过的说法带登记的分支、现在的分支和提交；没查成的带原因", () => {
  const moved = describeTreeRefusal({ kind: "branch_changed", reason: "branch_changed", state: { branch: "feat/2", head: TIP } }, "feat/1");
  expect(moved).toContain("registered branch feat/1, now on feat/2 at aaaaaaaaaaaa");
  expect(describeTreeRefusal({ kind: "unknown", reason: "merge_check_failed", detail: "offline", state: null }, "feat/1")).toContain("merge_check_failed: offline");
});
