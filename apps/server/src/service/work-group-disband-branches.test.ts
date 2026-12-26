import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { RemoteExecParams } from "../adapters/herdr-types.ts";
import { checkDirBeforeClosing, checkTreeBeforeClosing } from "./work-group-close-tree-check.ts";
import { dropGroupBranch } from "./work-group-disband-branches.ts";

const [TIP, STRAY] = ["a".repeat(40), "c".repeat(40)];
let repoCount = 0;

interface Repo {
  readonly merged?: boolean; readonly inTrunk?: boolean; readonly unpushed?: boolean; readonly dirty?: boolean;
  readonly branchExists?: boolean; readonly treeExists?: boolean; readonly statusFails?: boolean; readonly deleteFails?: boolean;
  readonly cherry?: ReturnType<typeof fakeHcExecResult>;
}

const fail = (code: number) => fakeHcExecResult({ code });
const ok = (stdout = "") => fakeHcExecResult({ stdout });

/** 假 git 按动词应答；没列出的动词一律成功、无输出。 */
const ANSWERS: Readonly<Record<string, (repo: Repo) => ReturnType<typeof fakeHcExecResult>>> = {
  test: (repo) => (repo.treeExists === false ? fail(1) : ok()),
  // 有没推的提交时，PR 头对不上本地头，只能靠 git cherry。
  gh: (repo) => ok(repo.merged === true ? JSON.stringify([{ number: 1, state: "MERGED", headRefOid: repo.unpushed === true ? "b".repeat(40) : TIP }]) : "[]"),
  "show-ref": (repo) => (repo.branchExists === false ? fail(1) : ok()),
  "rev-parse": () => ok(`${TIP}\n`),
  "symbolic-ref": () => ok("refs/heads/feat/one\n"),
  cherry: (repo) => repo.cherry ?? ok(`- ${TIP}\n`),
  "rev-list": (repo) => ok(repo.unpushed === true ? `${STRAY} ${TIP}\n` : ""),
  "merge-base": (repo) => (repo.inTrunk === true ? ok() : fail(1)),
  status: (repo) => (repo.statusFails === true ? fail(128) : ok(repo.dirty === true ? "?? draft.md\n" : "")),
  branch: (repo) => (repo.deleteFails === true ? fail(1) : ok()),
};

/** 假 git：记下全部命令。 */
function fakeRepo(repo: Repo) {
  repoCount += 1;
  const input = { machine: "m1", repoPath: `/srv/repo-close-${String(repoCount)}`, worktreePath: "/srv/wt/one", branch: "feat/one" };
  const calls: string[] = [];
  const answer = (argv: readonly string[]) => ANSWERS[(argv[0] === "git" ? argv[3] : argv[0]) ?? ""]?.(repo) ?? ok();
  const client = { execOnMachine: ({ argv }: RemoteExecParams) => { calls.push(argv.join(" ")); return Promise.resolve(answer(argv)); } };
  return { deps: { client }, input, deletes: () => calls.filter((call) => call.includes(" branch -D ")).length, calls };
}

describe("解散时收本地分支 (#1380)", () => {
  it.each([
    { when: "已合入、都推了", repo: { merged: true }, result: { status: "removed" }, deletes: 1 },
    { when: "没干过活的空分支，主干已包含它的头", repo: { inTrunk: true }, result: { status: "removed" }, deletes: 1 },
    { when: "没合入", repo: { cherry: ok(`+ ${TIP}\n`) }, result: { status: "kept", kind: "unmerged" }, deletes: 0 },
    { when: "合入以后又有没推的提交", repo: { merged: true, unpushed: true, inTrunk: true }, result: { status: "kept", kind: "unpushed" }, deletes: 0 },
    { when: "分支早没了", repo: { branchExists: false }, result: { status: "already_absent" }, deletes: 0 },
    { when: "git 不肯删", repo: { merged: true, deleteFails: true }, result: { status: "kept", kind: "unknown" }, deletes: 1 },
  ])("$when → $result.status", async ({ repo, result, deletes }) => {
    const fake = fakeRepo(repo);
    expect(await dropGroupBranch(fake.deps, fake.input)).toMatchObject(result);
    expect(fake.deletes()).toBe(deletes);
  });

  it.each(["main", "-D", ""])("分支名是「%s」：一条命令都不发", async (branch) => {
    const fake = fakeRepo({ merged: true, inTrunk: true });
    expect(await dropGroupBranch(fake.deps, { ...fake.input, branch })).toMatchObject({ status: "kept" });
    expect(fake.calls).toEqual([]);
  });

  it("没有 PR、提交已变基进主干（git cherry 全是 -）→ 本地分支收掉 (#1957)", async () => {
    const other = "b".repeat(40);
    const fake = fakeRepo({ cherry: ok(`- ${other}\n- ${TIP}\n`) });
    expect(await dropGroupBranch(fake.deps, fake.input)).toEqual({ status: "removed" });
    expect(fake.deletes()).toBe(1);
  });

  it("没有 PR、多一个主干里没有的提交（git cherry 有一行 +）→ 不收，说明原因 (#1957)", async () => {
    const other = "b".repeat(40);
    const fake = fakeRepo({ cherry: ok(`- ${other}\n+ ${TIP}\n`) });
    const outcome = await dropGroupBranch(fake.deps, fake.input);
    expect(outcome).toMatchObject({ status: "kept", kind: "unmerged" });
    expect(outcome.status === "kept" ? outcome.detail : "").toContain("the registered branch is not merged");
    expect(fake.deletes()).toBe(0);
  });

  it("没有 PR、git cherry 失败 → 不收 (#1957)", async () => {
    const fake = fakeRepo({ cherry: fail(128) });
    expect(await dropGroupBranch(fake.deps, fake.input)).toMatchObject({ status: "kept" });
    expect(fake.deletes()).toBe(0);
  });
});

describe("关人之前核目录 (#1380)", () => {
  it.each([
    { when: "都过了", repo: { merged: true }, problem: null },
    { when: "目录已经没了，分支合入了", repo: { merged: true, treeExists: false, dirty: true }, problem: null },
    { when: "没合入", repo: { cherry: ok(`+ ${TIP}\n`) }, problem: { kind: "unmerged", mergeProven: false } },
    { when: "有没推的提交", repo: { merged: true, unpushed: true }, problem: { kind: "unpushed", mergeProven: true } },
    { when: "有没提交的改动", repo: { merged: true, dirty: true }, problem: { kind: "dirty", mergeProven: true } },
    { when: "看不了有没有改动", repo: { merged: true, statusFails: true }, problem: { kind: "unknown", mergeProven: true } },
  ])("$when", async ({ repo, problem }) => {
    const fake = fakeRepo(repo);
    const found = await checkTreeBeforeClosing(fake.deps, fake.input);
    expect(found === null ? null : { kind: found.kind, mergeProven: found.mergeProven }).toEqual(problem);
  });
});

describe("待在登记目录以外时核那里 (#1380)", () => {
  const probeFails = (stderr: string) => ({ execOnMachine: ({ argv }: RemoteExecParams) => Promise.resolve(fakeHcExecResult(argv[0] === "test" ? {} : { code: 128, stderr })) });

  it("不是 git 目录：放行", async () => {
    expect(await checkDirBeforeClosing({ client: probeFails("fatal: not a git repository (or any of the parent directories): .git") }, "m1", "/srv/plain")).toBeNull();
  });

  it("认英文报错，所以命令要指定英文输出", async () => {
    const sent: string[][] = [];
    const client = { execOnMachine: ({ argv }: RemoteExecParams) => { sent.push([...argv]); return Promise.resolve(fakeHcExecResult(argv[0] === "test" ? {} : { code: 128, stderr: "fatal: not a git repository" })); } };
    await checkDirBeforeClosing({ client }, "m1", "/srv/plain");
    expect(sent.at(-1)?.slice(0, 3)).toEqual(["env", "LC_ALL=C", "git"]);
  });

  it("查不出是不是：不放行", async () => {
    expect(await checkDirBeforeClosing({ client: probeFails("fatal: detected dubious ownership") }, "m1", "/srv/odd")).toContain("could not verify");
  });

  it.each([
    { when: "目录已经没了", repo: { treeExists: false, dirty: true }, text: null },
    { when: "干净、都推了", repo: {}, text: null },
    { when: "有改动", repo: { dirty: true }, text: "uncommitted" },
    { when: "有没推的提交", repo: { unpushed: true }, text: "never pushed" },
    { when: "看不了状态", repo: { statusFails: true }, text: "could not verify" },
  ])("$when", async ({ repo, text }) => {
    const fake = fakeRepo(repo);
    const found = await checkDirBeforeClosing(fake.deps, "m1", "/srv/wt/elsewhere");
    // 报的话里有这几个字就算对上；对不上时拿整句话比，失败信息看得到它。
    expect(text !== null && found?.includes(text) === true ? text : found).toBe(text);
  });
});
