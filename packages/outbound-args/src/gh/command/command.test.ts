import { expect, it } from "vitest";
import {
  GH_NO_TEXT_WRITE_SUBCOMMANDS,
  GH_SAFE_READ_SUBCOMMANDS,
  analyzeGhCommand,
  parseGhRepoRef,
  verifyGhTargetRepo,
} from "../../index.ts";

it("parseGhRepoRef 与 verifyGhTargetRepo 归一化多种仓库格式并精确校验绑定项目", () => {
  expect(parseGhRepoRef("Org/Repo")).toEqual({
    host: "github.com",
    owner: "org",
    repo: "repo",
    canonical: "github.com/org/repo",
  });
  expect(parseGhRepoRef("github.com/Org/Repo.git")).toEqual({
    host: "github.com",
    owner: "org",
    repo: "repo",
    canonical: "github.com/org/repo",
  });
  expect(parseGhRepoRef("https://github.com/Org/Repo.git")).toEqual({
    host: "github.com",
    owner: "org",
    repo: "repo",
    canonical: "github.com/org/repo",
  });
  expect(parseGhRepoRef("git@github.com:Org/Repo.git")).toEqual({
    host: "github.com",
    owner: "org",
    repo: "repo",
    canonical: "github.com/org/repo",
  });
  expect(parseGhRepoRef("not-a-valid-repo")).toBeNull();

  expect(
    verifyGhTargetRepo({ rawRepos: ["Org/Repo"], boundRepo: "git@github.com:org/repo.git" }),
  ).toEqual({
    ok: true,
    targetRepo: {
      host: "github.com",
      owner: "org",
      repo: "repo",
      canonical: "github.com/org/repo",
    },
  });

  expect(
    verifyGhTargetRepo({ rawRepos: ["other-org/other-repo"], boundRepo: "org/repo" }),
  ).toMatchObject({ ok: false, code: "repo_mismatch" });

  expect(
    verifyGhTargetRepo({ rawRepos: ["org/repo", "other/repo"], boundRepo: "org/repo" }),
  ).toMatchObject({ ok: false, code: "conflicting_target_repo" });

  expect(
    verifyGhTargetRepo({ rawRepos: ["bad-format"], boundRepo: "org/repo" }),
  ).toMatchObject({ ok: false, code: "invalid_target_repo" });
});

it("gh -R/--repo（前置、中间、后置、连写、短参数簇）与 GH_REPO 与绑定项目不一致时明确拒绝", () => {
  const mismatchCases: ReadonlyArray<{
    readonly args: readonly string[];
    readonly env?: Readonly<Record<string, string | undefined>>;
  }> = [
    { args: ["issue", "comment", "97", "-R", "other-org/other-repo", "-b", "hi"] },
    { args: ["-R", "other-org/other-repo", "issue", "comment", "97", "-b", "hi"] },
    { args: ["issue", "--repo=other-org/other-repo", "comment", "97", "-b", "hi"] },
    { args: ["pr", "comment", "12", "-Rother-org/other-repo", "-b", "hi"] },
    { args: ["issue", "view", "97", "-cR", "other-org/other-repo"] },
    { args: ["issue", "comment", "97", "-b", "hi"], env: { GH_REPO: "other-org/other-repo" } },
    { args: ["issue", "comment", "97", "-b", "hi"], env: { GH_HOST: "ghe.example.com" } },
  ];

  for (const tc of mismatchCases) {
    const res = analyzeGhCommand(tc.args, {
      boundRepo: "ng-technology-llc/orca-board",
      ...(tc.env !== undefined ? { env: tc.env } : {}),
    });
    expect(res, `应拒绝跨仓：gh ${tc.args.join(" ")}`).toMatchObject({
      kind: "deny",
      code: "repo_mismatch",
    });
  }

  expect(
    analyzeGhCommand(["issue", "comment", "97", "-R", "ng-technology-llc/orca-board", "-b", "hi"], {
      boundRepo: "https://github.com/ng-technology-llc/orca-board.git",
    }),
  ).toMatchObject({
    kind: "outbound",
    targetRepo: { canonical: "github.com/ng-technology-llc/orca-board" },
  });
});

it("未知前置参数与未知 gh 子命令（别名/扩展）在 guard 模式下均 fail-closed 拒绝", () => {
  expect(
    analyzeGhCommand(["--unknown-global", "issue", "comment", "1", "-b", "hi"]),
  ).toMatchObject({ kind: "deny", code: "unrecognized_global_flag" });

  expect(analyzeGhCommand(["my-custom-alias", "1", "-b", "hi"])).toMatchObject({
    kind: "deny",
    code: "unrecognized_subcommand",
  });
});

it("审查回归：gh api/gist 短参数簇、pr review 布尔短参与 --attach 提取", () => {
  // gh api short cluster -if / -iF / -iX / -iH
  expect(
    analyzeGhCommand(["api", "-if", "body=token=secret", "repos/o/r/issues/1/comments"]),
  ).toMatchObject({
    kind: "outbound",
    inlineTexts: [
      { kind: "endpoint", label: "endpoint", text: "repos/o/r/issues/1/comments" },
      { kind: "flag", label: "--raw-field", text: "body=token=secret" },
    ],
  });
  expect(
    analyzeGhCommand(["api", "-iF", "body=@secret.md", "repos/o/r/issues/1/comments"]),
  ).toMatchObject({
    kind: "outbound",
    fileRefs: [{ kind: "api_field_file", pathText: "secret.md" }],
  });

  // gh gist create short cluster -pd
  expect(
    analyzeGhCommand(["gist", "create", "-pdtoken=secret", "clean.txt"]),
  ).toMatchObject({
    kind: "outbound",
    inlineTexts: [{ kind: "flag", label: "--desc", text: "token=secret" }],
  });

  // gh pr review -r -b and -a -R (boolean short flags must NOT swallow next flag)
  expect(
    analyzeGhCommand(["pr", "review", "167", "-r", "-b", "token=secret"]),
  ).toMatchObject({
    kind: "outbound",
    inlineTexts: [{ kind: "flag", label: "--body", text: "token=secret" }],
  });
  expect(
    analyzeGhCommand(["pr", "review", "167", "-a", "-R", "other-org/other-repo", "-b", "LGTM"], {
      boundRepo: "ng-technology-llc/orca-board",
    }),
  ).toMatchObject({ kind: "deny", code: "repo_mismatch" });

  // --attach <file>#<alt>
  expect(
    analyzeGhCommand(["issue", "comment", "12", "--attach", "./img.png#含私人词说明"]),
  ).toMatchObject({
    kind: "outbound",
    fileRefs: [{ kind: "attach_file", pathText: "./img.png" }],
    inlineTexts: [{ kind: "attach_alt", text: "含私人词说明" }],
  });
});

it("审查回归：未知子命令参数 fail-closed、带文字/跨仓写子命令照旧拒绝、无文字写不混入只读表且 auth 放行", () => {
  expect(
    analyzeGhCommand(["issue", "comment", "12", "--future-secret-flag", "val", "-b", "hi"]),
  ).toMatchObject({ kind: "deny", code: "unrecognized_flag" });

  for (const args of [
    ["issue", "develop", "1", "-n", "feat/priv"],
    ["repo", "sync"],
  ]) {
    expect(analyzeGhCommand(args), `带自由文字或跨仓写操作不应放行：gh ${args.join(" ")}`).toMatchObject({
      kind: "deny",
      code: "unrecognized_subcommand",
    });
  }

  for (const [key, args] of [
    ["issue:pin", ["issue", "pin", "1"]],
    ["issue:lock", ["issue", "lock", "1"]],
    ["pr:ready", ["pr", "ready", "1"]],
    ["pr:lock", ["pr", "lock", "1"]],
    ["pr:update-branch", ["pr", "update-branch", "1"]],
  ] as const) {
    expect(GH_SAFE_READ_SUBCOMMANDS.has(key), `${key} 不应出现在只读表`).toBe(false);
    expect(GH_NO_TEXT_WRITE_SUBCOMMANDS.has(key), `${key} 应在无文字写表`).toBe(true);
    expect(analyzeGhCommand(args), `无文字写子命令应放行：gh ${args.join(" ")}`).toMatchObject({
      kind: "passthrough",
    });
  }

  expect(analyzeGhCommand(["auth", "token"])).toMatchObject({ kind: "passthrough", group: "auth", action: "token" });
  expect(analyzeGhCommand(["auth", "login"])).toMatchObject({ kind: "passthrough", group: "auth", action: "login" });
});

it("审查回归：位置参数 URL、repo view 位置仓库与 gh api 端点/hostname/graphql 在绑定项目下跨仓必拒", () => {
  const bound = "ng-technology-llc/orca-board";
  const crossRepoCases: ReadonlyArray<readonly string[]> = [
    ["issue", "comment", "https://github.com/other-org/other-repo/issues/1", "-b", "hi"],
    ["issue", "view", "https://github.com/other-org/private/issues/1"],
    ["pr", "comment", "https://github.com/other-org/other-repo/pull/2", "-b", "hi"],
    ["pr", "review", "https://github.com/other-org/other-repo/pull/2", "-c", "-b", "hi"],
    ["repo", "view", "other-org/private"],
    ["api", "-X", "POST", "repos/other-org/other-repo/issues/1/comments", "-f", "body=clean"],
    ["api", "-X", "POST", "repos/ng-technology-llc/orca-board/../../other-org/other-repo/issues/1/comments", "-f", "body=clean"],
    ["api", "-X", "POST", "repos/ng-technology-llc/orca-board/%2e%2e/%2e%2e/other-org/other-repo/issues/1/comments", "-f", "body=clean"],
    ["api", "-X", "POST", "repos/ng-technology-llc/orca-board/./issues/1/comments", "-f", "body=clean"],
    ["api", "-X", "POST", "repos/ng-technology-llc/orca-board/issues%2f1", "-f", "body=clean"],
    ["api", "-X", "POST", "graphql", "-f", "query=mutation { x }"],
    ["api", "--hostname", "ghe.example.com", "repos/ng-technology-llc/orca-board/issues"],
    ["repo", "view", "-b", "ng-technology-llc/orca-board", "other-org/secret-private-repo"],
    ["repo", "view", "ng-technology-llc/orca-board", "other-org/secret-private-repo"],
  ];

  for (const args of crossRepoCases) {
    expect(
      analyzeGhCommand(args, { boundRepo: bound }),
      `绑定仓库下应拒绝跨仓：gh ${args.join(" ")}`,
    ).toMatchObject({ kind: "deny", code: "repo_mismatch" });
  }

  expect(
    analyzeGhCommand(["issue", "list", "--unknown-flag", "other-org/secret-private-repo"], {
      boundRepo: bound,
    }),
  ).toMatchObject({ kind: "deny", code: "unrecognized_flag" });

  expect(
    analyzeGhCommand(["issue", "comment", "https://github.com/ng-technology-llc/orca-board/issues/1", "-b", "ok"], {
      boundRepo: bound,
    }),
  ).toMatchObject({ kind: "outbound" });

  expect(
    analyzeGhCommand(["repo", "view", "ng-technology-llc/orca-board"], {
      boundRepo: bound,
    }),
  ).toMatchObject({ kind: "passthrough" });

  expect(
    analyzeGhCommand(["api", "-X", "POST", "repos/ng-technology-llc/orca-board/issues/1/comments", "-f", "body=ok"], {
      boundRepo: bound,
    }),
  ).toMatchObject({ kind: "outbound" });
});

it("第二次复查回归：gh 读子命令不把含斜杠的分支名、文件路径或搜索词误判为跨仓 OWNER/REPO", () => {
  const bound = "ng-technology-llc/orca-board";
  for (const args of [
    ["pr", "view", "feat/166-outbound-args"],
    ["pr", "checks", "feat/166-outbound-args"],
    ["pr", "diff", "feat/166-outbound-args"],
    ["pr", "checkout", "feat/166-outbound-args"],
    ["search", "code", "packages/outbound-args", "-R", bound],
    ["release", "verify-asset", "v1.0.0", "dist/app.tar.gz", "-R", bound],
  ]) {
    expect(
      analyzeGhCommand(args, { boundRepo: bound }),
      `含斜杠分支名/路径/搜索词不得误判跨仓：gh ${args.join(" ")}`,
    ).toMatchObject({ kind: "passthrough" });
  }
  expect(
    analyzeGhCommand(["pr", "view", " https://x@github.com/other-org/private/pull/1"], {
      boundRepo: bound,
    }),
  ).toMatchObject({ kind: "deny", code: "invalid_target_repo" });
  expect(
    analyzeGhCommand(["repo", "view", "https://x@github.com/ng-technology-llc/orca-board"], {
      boundRepo: bound,
    }),
  ).toMatchObject({ kind: "deny", code: "invalid_target_repo" });
  expect(
    analyzeGhCommand(["api", "repos/ng-technology-llc/orca-board//issues"], {
      boundRepo: bound,
      mode: "guard",
    }),
  ).toMatchObject({ kind: "deny", code: "repo_mismatch" });
});
