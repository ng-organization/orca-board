import { expect, it } from "vitest";
import { analyzeGhCommand } from "../../index.ts";

const BOUND_REPO = "ng-technology-llc/orca-board";

it("正常用法：绑定仓库下的合法完整资源 URL 与含斜杠分支名照常放行", () => {
  const allowedReadCases: ReadonlyArray<readonly string[]> = [
    ["pr", "view", "https://github.com/ng-technology-llc/orca-board/pull/167"],
    ["pr", "diff", "https://github.com/ng-technology-llc/orca-board/pull/167"],
    ["pr", "checks", "https://github.com/ng-technology-llc/orca-board/pull/167"],
    ["issue", "view", "https://github.com/ng-technology-llc/orca-board/issues/166"],
    ["pr", "view", "feat/166-outbound-args"],
    ["pr", "diff", "feat/166-outbound-args"],
  ];

  for (const args of allowedReadCases) {
    expect(
      analyzeGhCommand(args, { boundRepo: BOUND_REPO, mode: "guard" }),
      `guard 模式下合法本仓 URL 或分支名应放行：gh ${args.join(" ")}`,
    ).toMatchObject({ kind: "passthrough" });
  }
});

it("防绕过：gh 读命令位置参数含 userinfo、双斜杠或 % 编码的跨仓 URL 必须被拒", () => {
  const bypassUrlCases: ReadonlyArray<readonly string[]> = [
    ["pr", "view", "https://x@github.com/other-org/private/pull/1"],
    ["issue", "view", "https://user:pass@github.com/other-org/private/issues/2"],
    ["pr", "diff", "https://x@github.com/other-org/private/pull/1"],
    ["pr", "view", "https://github.com//other-org/private/pull/1"],
    ["pr", "checks", "https://github.com/other-org//private/pull/1"],
    ["pr", "view", "https://github.com/other-org/private%2egit/pull/1"],
    ["issue", "view", "https://github.com/other-org/priv%61te/issues/1"],
    ["pr", "view", "https://github.com/ng-technology-llc/orca-board/..%2f..%2fother-org/private/pull/1"],
  ];

  for (const args of bypassUrlCases) {
    expect(
      analyzeGhCommand(args, { boundRepo: BOUND_REPO, mode: "guard" }),
      `guard 模式下跨仓变形 URL 必须 fail-closed 拒绝：gh ${args.join(" ")}`,
    ).toMatchObject({ kind: "deny" });
  }
});

it("审查回归：不从位置链接取仓库的只读与标准写命令，位置含绑定仓库链接时仍必须核对 GH_REPO", () => {
  const boundPrUrl = `https://github.com/${BOUND_REPO}/pull/167`;
  const boundIssueUrl = `https://github.com/${BOUND_REPO}/issues/166`;
  const otherEnv = { GH_REPO: "other/x" };

  const mustRejectWithEnvRepo: ReadonlyArray<readonly string[]> = [
    ["run", "view", boundPrUrl],
    ["run", "list", boundPrUrl],
    ["run", "watch", boundPrUrl],
    ["run", "download", boundPrUrl],
    ["workflow", "view", boundPrUrl],
    ["workflow", "list", boundPrUrl],
    ["label", "list", boundIssueUrl],
    ["cache", "list", boundIssueUrl],
    ["release", "view", boundIssueUrl],
    ["release", "download", boundIssueUrl],
    ["issue", "list", boundIssueUrl],
    ["pr", "list", boundPrUrl],
    ["search", "code", boundIssueUrl],
    ["issue", "create", "-t", "hi", "-b", "body", boundIssueUrl],
    ["release", "create", "v1.0.0", boundIssueUrl],
    ["issue", "view", "166", boundIssueUrl],
    ["pr", "view", "167", boundPrUrl],
    ["issue", "edit", "166", boundIssueUrl, "-t", "x"],
  ];

  for (const args of mustRejectWithEnvRepo) {
    expect(
      analyzeGhCommand(args, { boundRepo: BOUND_REPO, env: otherEnv }),
      `不从位置链接取仓时不得被位置链接跳过 GH_REPO：gh ${args.join(" ")}`,
    ).toMatchObject({ kind: "deny", code: "repo_mismatch" });
  }

  for (const args of [
    ["issue", "view", boundIssueUrl],
    ["pr", "view", boundPrUrl],
    ["pr", "diff", boundPrUrl],
    ["pr", "checks", boundPrUrl],
    ["pr", "checkout", boundPrUrl],
    ["repo", "view", `https://github.com/${BOUND_REPO}`],
  ]) {
    expect(
      analyzeGhCommand(args, { boundRepo: BOUND_REPO, env: otherEnv }),
      `从位置链接取仓库的只读命令可代替 GH_REPO：gh ${args.join(" ")}`,
    ).toMatchObject({ kind: "passthrough" });
  }

  expect(
    analyzeGhCommand(["issue", "comment", boundIssueUrl, "-b", "ok"], {
      boundRepo: BOUND_REPO,
      env: otherEnv,
    }),
  ).toMatchObject({ kind: "outbound" });
});
