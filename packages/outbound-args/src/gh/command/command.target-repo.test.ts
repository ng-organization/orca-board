import { expect, it } from "vitest";
import { analyzeGhCommand } from "../../index.ts";

const NEW = "fake-new-org/fake-repo";
const OLD = "fake-old-org/fake-repo";
const OUTSIDE = ["other-org/other-repo", "fake-new-org/other-repo", "fake-old-org/other-repo"] as const;

/** 只绑一个地址；绑新地址、旧地址当别名；反过来。targets 是该放行的仓库。 */
const CONFIGS = [
  { options: { boundRepo: NEW }, targets: [NEW] },
  { options: { boundRepo: NEW, boundRepoAliases: OLD }, targets: [NEW, OLD] },
  { options: { boundRepo: OLD, boundRepoAliases: NEW }, targets: [NEW, OLD] },
] as const;

interface TargetCase {
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

/** 不带目标时要看当前目录的命令，每类都有。 */
const CWD_COMMANDS: readonly (readonly string[])[] = [
  ["run", "rerun", "1"],
  ["run", "cancel", "1"],
  ["issue", "comment", "1", "--body", "hello"],
  ["issue", "view", "1"],
  ["pr", "list"],
  ["api", "-X", "POST", "repos/:owner/:repo/actions/runs/1/rerun-failed-jobs"],
  ["api", "-X", "POST", "repos/{owner}/{repo}/actions/runs/1/rerun-failed-jobs"],
  ["api", "repos/{owner}/{repo}/pulls"],
];

/** 显式指定目标仓库的各种写法 × 命令种类。 */
const explicitCases = (repo: string): readonly TargetCase[] => [
  { args: ["run", "rerun", "1", "-R", repo] },
  { args: ["run", "cancel", "1", "--repo", repo] },
  { args: ["issue", "view", "1", "-R", repo] },
  { args: ["issue", "view", "1", "--repo", repo] },
  { args: ["issue", "view", "1", `--repo=${repo}`] },
  { args: ["pr", "list", "--repo", repo] },
  { args: ["issue", "comment", "1", "-b", "hello", "-R", repo] },
  { args: ["issue", "comment", "1", "--body", "hello", "-R", repo] },
  { args: ["-R", repo, "issue", "comment", "1", "-b", "hello"] },
  { args: ["issue", "view", `https://github.com/${repo}/issues/1`] },
  { args: ["pr", "view", `https://github.com/${repo}/pull/1`] },
  { args: ["issue", "comment", `https://github.com/${repo}/issues/1`, "-b", "hello"] },
  { args: ["issue", "comment", `https://github.com/${repo}/issues/1`, "--body", "hello"] },
  { args: ["api", "-X", "POST", `repos/${repo}/actions/runs/1/rerun-failed-jobs`] },
  { args: ["api", `repos/${repo}/pulls`] },
  ...CWD_COMMANDS.map((args) => ({ args, env: { GH_REPO: repo } })),
];

const describeCase = (tc: TargetCase, options: object): string =>
  `gh ${tc.args.join(" ")} ${JSON.stringify({ env: tc.env, ...options })}`;

it("显式指定绑定仓库或它的别名时放行，不再看当前目录", () => {
  for (const { options, targets } of CONFIGS) {
    for (const tc of targets.flatMap(explicitCases)) {
      const decision = analyzeGhCommand(tc.args, { ...options, ...(tc.env !== undefined ? { env: tc.env } : {}) });
      expect(decision.kind, describeCase(tc, options)).not.toBe("deny");
      expect(decision, describeCase(tc, options)).not.toHaveProperty("usesCwdRepo");
    }
  }
});

it("显式指定别的仓库（含同 owner 的另一个仓库）时拒绝，并点出那个仓库", () => {
  for (const { options } of CONFIGS) {
    for (const repo of OUTSIDE) {
      for (const tc of explicitCases(repo)) {
        const decision = analyzeGhCommand(tc.args, { ...options, ...(tc.env !== undefined ? { env: tc.env } : {}) });
        expect(decision, describeCase(tc, options)).toMatchObject({ kind: "deny", code: "repo_mismatch" });
        expect(decision.kind === "deny" ? decision.actualRepo : "", describeCase(tc, options)).toContain(repo);
      }
    }
  }
});

it("没指定目标时标记要看当前目录；绑定仓库或别名写坏时一律拒绝", () => {
  for (const args of CWD_COMMANDS) {
    for (const { options } of CONFIGS) {
      expect(analyzeGhCommand(args, options), describeCase({ args }, options)).toMatchObject({ usesCwdRepo: true });
    }
  }
  const malformed = [
    { boundRepo: "not-a-repo" },
    ...["not-a-repo", "foo bar", `${OLD},not-a-repo`].map((boundRepoAliases) => ({ boundRepo: NEW, boundRepoAliases })),
  ];
  for (const options of malformed) {
    for (const tc of [...CWD_COMMANDS.map((args): TargetCase => ({ args })), ...explicitCases(NEW)]) {
      expect(
        analyzeGhCommand(tc.args, { ...options, ...(tc.env !== undefined ? { env: tc.env } : {}) }),
        describeCase(tc, options),
      ).toMatchObject({ kind: "deny", code: "invalid_target_repo" });
    }
  }
});
