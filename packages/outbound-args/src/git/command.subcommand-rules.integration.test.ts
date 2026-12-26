import { expect, it } from "vitest";
import { resolveGitCommandSync } from "../index.ts";

const BUILTIN_MERGE_STRATEGIES = [
  "ort",
  "recursive",
  "resolve",
  "octopus",
  "ours",
  "subtree",
] as const;

it("bisect：run、view 与 visualize（带或不带参数）一律拒绝；start、good、bad、log、reset 照常放行", () => {
  for (const args of [
    ["bisect", "run", "make"],
    ["bisect", "view"],
    ["bisect", "view", "HEAD~2..HEAD"],
    ["bisect", "visualize"],
    ["bisect", "visualize", "some-alias"],
  ] as const) {
    expect(resolveGitCommandSync(args), `应拒绝：git ${args.join(" ")}`).toMatchObject({
      kind: "deny",
    });
  }

  for (const args of [
    ["bisect", "start"],
    ["bisect", "good", "HEAD~1"],
    ["bisect", "bad", "HEAD"],
    ["bisect", "log"],
    ["bisect", "reset"],
  ] as const) {
    expect(resolveGitCommandSync(args), `应放行：git ${args.join(" ")}`).toMatchObject({
      kind: "passthrough",
      subcommand: "bisect",
    });
  }
});

it("合并策略名：五个子命令的 --strategy、缩写与 -s（含连写与短开关组合）只认六个自带名字", () => {
  const disallowedCases: ReadonlyArray<readonly string[]> = [
    ["merge", "--strategy", "evil", "branch-a"],
    ["merge", "--strategy=evil", "branch-a"],
    ["merge", "--strat=evil", "branch-a"],
    ["merge", "--strat", "evil", "branch-a"],
    ["merge", "-s", "evil", "branch-a"],
    ["merge", "-sevil", "branch-a"],
    ["merge", "-qs", "evil", "branch-a"],
    ["merge", "-qsevil", "branch-a"],
    ["pull", "--strategy", "evil", "origin", "main"],
    ["pull", "--strategy=evil", "origin", "main"],
    ["pull", "--strat=evil", "origin", "main"],
    ["pull", "-s", "evil", "origin", "main"],
    ["pull", "-sevil", "origin", "main"],
    ["pull", "-qs", "evil", "origin", "main"],
    ["pull", "-qsevil", "origin", "main"],
    ["rebase", "--strategy", "evil", "origin/main"],
    ["rebase", "--strategy=evil", "origin/main"],
    ["rebase", "--strat=evil", "origin/main"],
    ["rebase", "-s", "evil", "origin/main"],
    ["rebase", "-sevil", "origin/main"],
    ["rebase", "-qs", "evil", "origin/main"],
    ["rebase", "-qsevil", "origin/main"],
    ["cherry-pick", "--strategy", "evil", "HEAD"],
    ["cherry-pick", "--strategy=evil", "HEAD"],
    ["cherry-pick", "--strat=evil", "HEAD"],
    ["revert", "--strategy", "evil", "HEAD"],
    ["revert", "--strategy=evil", "HEAD"],
    ["revert", "--strat=evil", "HEAD"],
  ];

  for (const args of disallowedCases) {
    expect(resolveGitCommandSync(args), `应拒绝非自带策略名：git ${args.join(" ")}`).toMatchObject({
      kind: "deny",
    });
  }

  for (const strategy of BUILTIN_MERGE_STRATEGIES) {
    for (const subcommand of ["merge", "cherry-pick", "rebase", "revert", "pull"] as const) {
      expect(
        resolveGitCommandSync([subcommand, "--strategy", strategy, "HEAD"]),
        `自带策略应放行：git ${subcommand} --strategy ${strategy}`,
      ).toMatchObject({
        kind: "passthrough",
        subcommand,
      });
    }
  }

  for (const args of [
    ["merge", "-Xtheirs", "branch-a"],
    ["cherry-pick", "-Xtheirs", "HEAD"],
    ["rebase", "-Xtheirs", "origin/main"],
    ["revert", "--strategy-option=theirs", "HEAD"],
    ["merge", "branch-a"],
    ["pull", "origin", "main"],
  ] as const) {
    expect(resolveGitCommandSync(args), `-X 或无策略写法应放行：git ${args.join(" ")}`).toMatchObject({
      kind: "passthrough",
    });
  }
});
