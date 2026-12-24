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
}

/** 假 git：按命令里的动词应答，记下全部命令。 */
function fakeRepo(repo: Repo) {
  repoCount += 1;
  const input = { machine: "m1", repoPath: `/srv/repo-close-${String(repoCount)}`, worktreePath: "/srv/wt/one", branch: "feat/one" };
  const calls: string[] = [];
  const fail = (code: number) => fakeHcExecResult({ code });
  const ok = (stdout = "") => fakeHcExecResult({ stdout });
  const answer = (argv: readonly string[]) => {
    const verb = argv[0] === "git" ? argv[3] : argv[0];
    switch (verb) {
      case "test": return repo.treeExists === false ? fail(1) : ok();
      // 有没推的提交时，PR 头对不上本地头，只能靠 git cherry。
      case "gh": return ok(repo.merged === true ? JSON.stringify([{ number: 1, state: "MERGED", headRefOid: repo.unpushed === true ? "b".repeat(40) : TIP }]) : "[]");
      case "show-ref": return repo.branchExists === false ? fail(1) : ok();
      case "rev-parse": return ok(`${TIP}\n`);
      case "symbolic-ref": return ok("refs/heads/feat/one\n");
      case "cherry": return ok(`- ${TIP}\n`);
      case "rev-list": return ok(repo.unpushed === true ? `${STRAY} ${TIP}\n` : "");
      case "merge-base": return repo.inTrunk === true ? ok() : fail(1);
      case "status": return repo.statusFails === true ? fail(128) : ok(repo.dirty === true ? "?? draft.md\n" : "");
      case "branch": return repo.deleteFails === true ? fail(1) : ok();
      case undefined:
      default: return ok();
    }
  };
  const client = { execOnMachine: ({ argv }: RemoteExecParams) => { calls.push(argv.join(" ")); return Promise.resolve(answer(argv)); } };
  return { deps: { client }, input, deletes: () => calls.filter((call) => call.includes(" branch -D ")).length, calls };
}

describe("解散时收本地分支 (#1380)", () => {
  it.each([
    { when: "已合入、都推了", repo: { merged: true }, result: { status: "removed" }, deletes: 1 },
    { when: "没干过活的空分支，主干已包含它的头", repo: { inTrunk: true }, result: { status: "removed" }, deletes: 1 },
    { when: "没合入", repo: {}, result: { status: "kept", kind: "unmerged" }, deletes: 0 },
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
});

describe("关人之前核目录 (#1380)", () => {
  it.each([
    { when: "都过了", repo: { merged: true }, problem: null },
    { when: "目录已经没了，分支合入了", repo: { merged: true, treeExists: false, dirty: true }, problem: null },
    { when: "没合入", repo: {}, problem: { kind: "unmerged", mergeProven: false } },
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
    if (text === null) expect(found).toBeNull();
    else expect(found).toContain(text);
  });
});
