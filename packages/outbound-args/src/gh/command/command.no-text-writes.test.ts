import { expect, it } from "vitest";
import {
  GH_NO_TEXT_WRITE_SUBCOMMANDS,
  GH_SAFE_READ_SUBCOMMANDS,
  analyzeGhCommand,
} from "../../index.ts";

const BOUND_REPO = "ng-technology-llc/orca-board";

const PASS_THROUGH_REPRESENTATIVE_CASES: Readonly<Record<string, readonly (readonly string[])[]>> = {
  "cache:delete": [
    ["cache", "delete", "1234"],
    ["cache", "delete", "--all", "--ref", "refs/heads/main", "--succeed-on-no-caches"],
  ],
  "issue:delete": [["issue", "delete", "42", "--yes"]],
  "issue:lock": [["issue", "lock", "42", "-r", "resolved"]],
  "issue:pin": [["issue", "pin", "42"]],
  "issue:unlock": [["issue", "unlock", "42"]],
  "issue:unpin": [["issue", "unpin", "42"]],
  "label:delete": [["label", "delete", "stale", "--yes"]],
  "pr:lock": [["pr", "lock", "99", "--reason", "off_topic"]],
  "pr:ready": [
    ["pr", "ready", "99"],
    ["pr", "ready", "99", "--undo"],
  ],
  "pr:unlock": [["pr", "unlock", "99"]],
  "pr:update-branch": [
    ["pr", "update-branch", "99"],
    ["pr", "update-branch", "99", "--rebase"],
  ],
  "release:delete": [["release", "delete", "v1.0.0", "--cleanup-tag", "-y"]],
  "release:delete-asset": [["release", "delete-asset", "v1.0.0", "app.tar.gz", "-y"]],
  "run:cancel": [
    ["run", "cancel", "12345"],
    ["run", "cancel", "12345", "--force"],
  ],
  "run:delete": [["run", "delete", "12345"]],
  "run:rerun": [
    ["run", "rerun", "12345"],
    ["run", "rerun", "12345", "--failed", "--debug"],
    ["run", "rerun", "12345", "-j", "67890"],
  ],
  "workflow:disable": [["workflow", "disable", "ci.yml"]],
  "workflow:enable": [["workflow", "enable", "ci.yml"]],
};

it("无文字写清单每一项都有典型参数放行测试，且均不在只读表中", () => {
  const testedKeys = Object.keys(PASS_THROUGH_REPRESENTATIVE_CASES).sort();
  const actualKeys = [...GH_NO_TEXT_WRITE_SUBCOMMANDS].sort();
  expect(testedKeys).toEqual(actualKeys);

  for (const [key, invocations] of Object.entries(PASS_THROUGH_REPRESENTATIVE_CASES)) {
    expect(GH_SAFE_READ_SUBCOMMANDS.has(key), `${key} 不应在只读表`).toBe(false);
    for (const args of invocations) {
      expect(
        analyzeGhCommand(args, { boundRepo: BOUND_REPO }),
        `无文字写命令应放行：gh ${args.join(" ")}`,
      ).toMatchObject({ kind: "passthrough" });
      expect(
        analyzeGhCommand([...args, "-R", BOUND_REPO], { boundRepo: BOUND_REPO }),
        `指向绑定仓库应放行：gh ${args.join(" ")} -R ${BOUND_REPO}`,
      ).toMatchObject({ kind: "passthrough" });
    }
  }
});

it("无文字写命令上的跨仓 URL、短参簇 -R、GH_REPO、GH_HOST 与未知短参一律拦截", () => {
  const crossRepoCases: ReadonlyArray<{
    readonly args: readonly string[];
    readonly env?: Readonly<Record<string, string | undefined>>;
  }> = [
    { args: ["issue", "pin", "https://github.com/other/repo/issues/1"] },
    { args: ["issue", "unlock", "https://github.com/other/repo/issues/1"] },
    { args: ["pr", "ready", "https://github.com/other/repo/pull/2"] },
    { args: ["pr", "update-branch", "https://github.com/other/repo/pull/2", "--rebase"] },
    { args: ["run", "rerun", "123", "-dR", "other/repo"] },
    { args: ["release", "delete", "v1.0.0", "-yR", "other/repo"] },
    { args: ["run", "cancel", "123"], env: { GH_REPO: "other/repo" } },
    { args: ["run", "rerun", "123"], env: { GH_HOST: "ghe.example.com" } },
  ];

  for (const tc of crossRepoCases) {
    expect(
      analyzeGhCommand(tc.args, {
        boundRepo: BOUND_REPO,
        ...(tc.env !== undefined ? { env: tc.env } : {}),
      }),
      `应拦截跨仓：gh ${tc.args.join(" ")}`,
    ).toMatchObject({ kind: "deny", code: "repo_mismatch" });
  }

  for (const badFlagArgs of [
    ["run", "rerun", "123", "-Z"],
    ["run", "rerun", "123", "-dZ"],
    ["pr", "update-branch", "12", "--unknown-opt"],
    ["workflow", "enable", "ci.yml", "--bogus=true"],
  ]) {
    expect(
      analyzeGhCommand(badFlagArgs, { boundRepo: BOUND_REPO }),
      `应拦截未知参数：gh ${badFlagArgs.join(" ")}`,
    ).toMatchObject({ kind: "deny", code: "unrecognized_flag" });
  }
});

it("带自由文字或跨仓风险的写子命令不在无文字写清单中，照旧拒绝", () => {
  for (const args of [
    ["workflow", "run", "ci.yml", "-f", "msg=secret"],
    ["pr", "revert", "12", "-t", "revert title"],
    ["issue", "develop", "1", "-n", "feat/priv"],
    ["issue", "transfer", "1", "other/repo"],
    ["label", "create", "secret-label"],
    ["label", "clone", "other/repo"],
    ["repo", "rename", "new-name"],
    ["repo", "sync"],
    ["repo", "fork", "other/repo"],
    ["secret", "delete", "MY_SECRET"],
    ["variable", "delete", "MY_VAR"],
  ]) {
    expect(
      analyzeGhCommand(args, { boundRepo: BOUND_REPO }),
      `应拒绝：gh ${args.join(" ")}`,
    ).toMatchObject({ kind: "deny", code: "unrecognized_subcommand" });
  }
});

it("审查回归：不从位置链接取仓库的无文字写命令，位置含绑定仓库链接时仍必须核对 GH_REPO", () => {
  const boundPrUrl = `https://github.com/${BOUND_REPO}/pull/1`;
  const boundIssueUrl = `https://github.com/${BOUND_REPO}/issues/1`;
  const otherEnv = { GH_REPO: "other/x" };

  // run / label / workflow / cache / release 类无文字写命令不从位置链接取仓库，无 -R 时必须核对 GH_REPO
  const mustRejectWithEnvRepo: ReadonlyArray<readonly string[]> = [
    ["run", "rerun", boundPrUrl, "--job", "456"],
    ["run", "cancel", boundPrUrl],
    ["run", "delete", boundPrUrl],
    ["label", "delete", boundIssueUrl, "--yes"],
    ["workflow", "disable", boundIssueUrl],
    ["workflow", "enable", boundIssueUrl],
    ["cache", "delete", boundIssueUrl],
    ["release", "delete", boundIssueUrl, "--yes"],
    ["release", "delete-asset", boundIssueUrl, "app.tar.gz", "--yes"],
    // 即使真从链接取仓的命令，首位不是链接（数字+尾随链接）也不能跳过 GH_REPO
    ["issue", "pin", "1", boundIssueUrl],
    ["pr", "ready", "1", boundPrUrl],
  ];

  for (const args of mustRejectWithEnvRepo) {
    expect(
      analyzeGhCommand(args, { boundRepo: BOUND_REPO, env: otherEnv }),
      `无 -R 且 GH_REPO 越界时不得被位置链接骗过：gh ${args.join(" ")}`,
    ).toMatchObject({ kind: "deny", code: "repo_mismatch" });
  }

  // 显式传 -R 指向绑定仓库时覆盖 GH_REPO，照常放行
  expect(
    analyzeGhCommand(["run", "rerun", "123", "--job", "456", "-R", BOUND_REPO], {
      boundRepo: BOUND_REPO,
      env: otherEnv,
    }),
  ).toMatchObject({ kind: "passthrough" });

  // 真从位置链接取仓库的 issue / pr 无文字写命令，唯一位置参数为绑定仓库链接时可代替 GH_REPO
  const urlOverridesEnvRepo: ReadonlyArray<readonly string[]> = [
    ["issue", "delete", boundIssueUrl, "--yes"],
    ["issue", "lock", boundIssueUrl, "-r", "resolved"],
    ["issue", "pin", boundIssueUrl],
    ["issue", "unlock", boundIssueUrl],
    ["issue", "unpin", boundIssueUrl],
    ["pr", "lock", boundPrUrl, "-r", "spam"],
    ["pr", "ready", boundPrUrl],
    ["pr", "unlock", boundPrUrl],
    ["pr", "update-branch", boundPrUrl, "--rebase"],
  ];

  for (const args of urlOverridesEnvRepo) {
    expect(
      analyzeGhCommand(args, { boundRepo: BOUND_REPO, env: otherEnv }),
      `从位置链接取仓库的命令在唯一位置为绑定仓库链接时可代替 GH_REPO：gh ${args.join(" ")}`,
    ).toMatchObject({ kind: "passthrough" });
  }
});
