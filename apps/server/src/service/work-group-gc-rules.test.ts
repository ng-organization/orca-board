import { describe, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrExecResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { dropScratchWorktrees, evaluateWorktreeReapEligibility } from "./work-group-gc-rules.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";

const EMPTY_CTX: MachineLookupContext = { byCode: new Map(), byName: new Map() };
const BASE_INPUT = {
  machine: "m1",
  machineCode: "m1",
  repoPath: "/srv/repo",
  worktreePath: "/srv/wt/feat-1",
  branch: "feat/1",
  terminals: [],
  machineCtx: EMPTY_CTX,
} as const;

function fakeClient(handler: (params: RemoteExecParams) => HerdrExecResult | Promise<HerdrExecResult>) {
  return { client: { execOnMachine: (params: RemoteExecParams) => Promise.resolve(handler(params)) } };
}

describe("work-group-gc-rules evaluateWorktreeReapEligibility", () => {
  it("fails closed when gh pr list fails", async () => {
    const deps = fakeClient((params) => {
      if (params.argv[0] === "git" && params.argv.includes("rev-parse")) return fakeHcExecResult({ stdout: "abc123\n" });
      if (params.argv[0] === "gh") return fakeHcExecResult({ code: 1, stderr: "offline" });
      return fakeHcExecResult();
    });
    expect(await evaluateWorktreeReapEligibility(deps, BASE_INPUT)).toMatchObject({ eligible: false, mergeProven: false, reason: "merge_check_failed" });
  });

  it("rejects empty git cherry output even when a merged PR exists", async () => {
    const deps = fakeClient((params) => {
      if (params.argv[0] === "git" && params.argv.includes("rev-parse")) return fakeHcExecResult({ stdout: "localsha\n" });
      if (params.argv[0] === "git" && params.argv.includes("cherry")) return fakeHcExecResult({ stdout: "\n" });
      return fakeHcExecResult();
    });
    expect(await evaluateWorktreeReapEligibility(deps, { ...BASE_INPUT, mergedPrHeads: ["othersha"] })).toMatchObject({
      eligible: false,
      reason: "unmerged_commits",
    });
  });

  it("fails closed when git status fails on an existing worktree", async () => {
    const deps = fakeClient((params) => {
      if (params.argv[0] === "git" && params.argv.includes("rev-parse")) return fakeHcExecResult({ stdout: "abc123\n" });
      if (params.argv.includes("symbolic-ref")) return fakeHcExecResult({ stdout: "refs/heads/feat/1\n" });
      if (params.argv[0] === "test") return fakeHcExecResult({ code: 0 });
      if (params.argv[0] === "git" && params.argv.includes("status")) return fakeHcExecResult({ code: 128, stderr: "boom" });
      return fakeHcExecResult();
    });
    expect(await evaluateWorktreeReapEligibility(deps, { ...BASE_INPUT, mergedPrHeads: ["abc123"] })).toMatchObject({
      eligible: false,
      reason: "status_check_failed",
    });
  });

  it("已证明合入、只是有未提交改动：不收，但说明已合入", async () => {
    const answers = { "rev-parse": "abc123\n", "symbolic-ref": "refs/heads/feat/1\n", status: "?? new.md\n" };
    const deps = fakeClient((params) => fakeHcExecResult({ stdout: Object.entries(answers).find(([verb]) => params.argv.includes(verb))?.[1] ?? "" }));
    expect(await evaluateWorktreeReapEligibility(deps, { ...BASE_INPUT, mergedPrHeads: ["abc123"] })).toMatchObject({ eligible: false, mergeProven: true, reason: "dirty_worktree" });
  });

  it("查完三样以后目录又多了一个提交：不收", async () => {
    let looks = 0;
    const deps = fakeClient((params) => {
      if (params.argv.includes("symbolic-ref")) return fakeHcExecResult({ stdout: "refs/heads/feat/1\n" });
      if (params.argv.at(-1) === "HEAD") return fakeHcExecResult({ stdout: (looks += 1) === 1 ? "abc123\n" : "def456\n" });
      return fakeHcExecResult({ stdout: params.argv.includes("rev-parse") ? "abc123\n" : "" });
    });
    expect(await evaluateWorktreeReapEligibility(deps, { ...BASE_INPUT, mergedPrHeads: ["abc123"] })).toMatchObject({ eligible: false, mergeProven: true, reason: "head_changed" });
  });

});

describe("work-group-gc-rules 动手前最后复看", () => {
  it.each([
    { when: "HEAD 读不出来", broken: "HEAD", reason: "head_unreadable", refusal: { kind: "unknown", mergeProven: true } },
    { when: "有没有改动问不出来", broken: "--untracked-files=normal", reason: "status_check_failed", refusal: { kind: "unknown", mergeProven: true } },
  ])("最后复看时$when：不收，带上没过的说法好通知负责人", async ({ broken, reason, refusal }) => {
    let headLooks = 0;
    const deps = fakeClient((params) => {
      const last = params.argv.at(-1);
      if (params.argv.includes("rev-parse") && last === "HEAD") headLooks += 1;
      if (last === broken && !(broken === "HEAD" && headLooks < 2) && !params.argv.includes("symbolic-ref")) return fakeHcExecResult({ code: 128, stderr: "boom" });
      if (params.argv.includes("symbolic-ref")) return fakeHcExecResult({ stdout: "refs/heads/feat/1\n" });
      return fakeHcExecResult({ stdout: params.argv.includes("rev-parse") ? "abc123\n" : "" });
    });
    expect(await evaluateWorktreeReapEligibility(deps, { ...BASE_INPUT, mergedPrHeads: ["abc123"] })).toMatchObject({ eligible: false, reason, refusal });
  });

  it("rejects invalid branch names starting with dash", async () => {
    const deps = fakeClient(() => fakeHcExecResult());
    expect(await evaluateWorktreeReapEligibility(deps, { ...BASE_INPUT, branch: "-bad" })).toMatchObject({
      eligible: false,
      reason: "invalid_input",
    });
  });
});

describe("work-group-gc-rules dropScratchWorktrees 路径防线", () => {
  it.each(["/", "", "relative/dir", "/data/../srv/repo", "/data/a\nb", "/data/a\0b"])("拒绝不安全的 scratchDir %j：不碰 git", async (scratchDir) => {
    const calls: RemoteExecParams[] = [];
    const deps = fakeClient((params) => {
      calls.push(params);
      return fakeHcExecResult();
    });
    const res = await dropScratchWorktrees(deps, { machine: "m1", repoPath: "/srv/repo", scratchDir });
    expect(res.ok).toBe(false);
    expect(calls).toEqual([]);
  });
});
