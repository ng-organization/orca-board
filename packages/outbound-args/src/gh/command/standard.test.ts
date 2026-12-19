import { expect, it } from "vitest";
import { analyzeGhCommand } from "./command.ts";
import { scanStandardGhRule } from "./standard.ts";
import { STANDARD_GH_RULES } from "../rules/rules.ts";

it("scanStandardGhRule parses --head, -H, --head=, and short option clusters on gh pr create", () => {
  const prCreateRule = STANDARD_GH_RULES["pr:create"];
  if (prCreateRule === undefined) throw new Error("Missing pr:create rule");

  expect(scanStandardGhRule(["--fill", "--head", "feat-a"], prCreateRule, [])).toMatchObject({
    isOutbound: true,
    fillsFromGit: true,
    headBranch: "feat-a",
  });
  expect(scanStandardGhRule(["--fill-first", "-H", "feat-b", "--base", "main"], prCreateRule, [])).toMatchObject({
    isOutbound: true,
    fillsFromGit: true,
    baseBranch: "main",
    headBranch: "feat-b",
  });
  expect(scanStandardGhRule(["--fill-verbose", "--head=owner:feat-c"], prCreateRule, [])).toMatchObject({
    isOutbound: true,
    fillsFromGit: true,
    headBranch: "owner:feat-c",
  });
  expect(scanStandardGhRule(["-dfH", "feat-cluster", "-Bmain"], prCreateRule, [])).toMatchObject({
    isOutbound: true,
    fillsFromGit: true,
    baseBranch: "main",
    headBranch: "feat-cluster",
  });
  expect(scanStandardGhRule(["-fHfeat-inline"], prCreateRule, [])).toMatchObject({
    isOutbound: true,
    fillsFromGit: true,
    headBranch: "feat-inline",
  });
  expect(scanStandardGhRule(["--fill", "--head="], prCreateRule, [])).toMatchObject({
    isOutbound: true,
    fillsFromGit: true,
    headBranch: "",
  });
  expect(analyzeGhCommand(["pr", "create", "-f", "-H", "feat-z", "-B", "release"])).toMatchObject({
    kind: "outbound",
    fillsFromGit: true,
    headBranch: "feat-z",
    baseBranch: "release",
  });
});

it("extracts --recover and --recover= as outbound fileRefs on pr create and issue create", () => {
  for (const args of [
    ["pr", "create", "--recover", "tmp/pr-recover.json"],
    ["pr", "create", "--recover=tmp/pr-recover.json"],
    ["issue", "create", "--recover", "tmp/issue-recover.json"],
    ["issue", "create", "--recover=tmp/issue-recover.json"],
    ["issue", "new", "--recover=tmp/issue-recover.json"],
  ]) {
    const decision = analyzeGhCommand(args);
    expect(decision, args.join(" ")).toMatchObject({
      kind: "outbound",
      fileRefs: [{ kind: "flag", label: "--recover" }],
    });
  }

  expect(analyzeGhCommand(["pr", "create", "--recover", "r.json", "--help"])).toMatchObject({
    kind: "outbound",
    fileRefs: [{ kind: "flag", label: "--recover", pathText: "r.json" }],
  });

  expect(analyzeGhCommand(["issue", "comment", "1", "--recover", "r.json"])).toMatchObject({
    kind: "deny",
    code: "unrecognized_flag",
  });
});
