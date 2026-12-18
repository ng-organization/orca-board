import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  analyzeGhArgs,
  checkGhInvocation,
  findRealGhBinary,
  resolvePrivateConfigPath,
  runGhWrapper,
  type GuardDeps,
} from "../../check-outbound-github.ts";
import { writeExecutableScript } from "../../testing/fixtures/executable-script.ts";

const SCRIPT_PATH = resolve(import.meta.dirname, "..", "..", "check-outbound-github.ts");

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "orca-gh-find-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

it("非发文字命令、只读命令与帮助命令一律不拦", () => {
  const nonOutbound: ReadonlyArray<readonly string[]> = [
    [],
    ["issue", "view", "23", "--comments"],
    ["pr", "list", "--state", "open"],
    ["pr", "checks", "12"],
    ["issue", "close", "23"],
    ["pr", "merge", "12", "--squash"],
    ["release", "view", "v1.0.0"],
    ["api", "repos/org/repo/issues"],
    ["api", "-X", "GET", "repos/org/repo/issues", "-f", "per_page=10"],
    ["issue", "create", "--help"],
    ["help", "issue"],
    ["--version"],
  ];

  for (const args of nonOutbound) {
    expect(analyzeGhArgs(args).isOutbound, `不应拦：gh ${args.join(" ")}`).toBe(false);
  }
});

it("准确识别发文字命令并提取内联字段、引用文件与标准输入标记", () => {
  const issueCreate = analyzeGhArgs([
    "-R",
    "org/repo",
    "issue",
    "create",
    "-t",
    "标题",
    "--body=正文",
    "--body-file",
    "./extra.md",
  ]);
  expect(issueCreate.isOutbound).toBe(true);
  expect(issueCreate.inlineTexts).toEqual([
    { label: "--title", text: "标题" },
    { label: "--body", text: "正文" },
  ]);
  expect(issueCreate.fileRefs).toEqual([{ label: "--body-file", pathText: "./extra.md" }]);

  const prReview = analyzeGhArgs(["pr", "review", "5", "--comment", "-dF", "review.md"]);
  expect(prReview.isOutbound).toBe(true);
  expect(prReview.fileRefs).toEqual([{ label: "--body-file", pathText: "review.md" }]);

  const issueClose = analyzeGhArgs(["issue", "close", "23", "-c", "关闭说明"]);
  expect(issueClose.isOutbound).toBe(true);
  expect(issueClose.inlineTexts).toEqual([{ label: "--comment", text: "关闭说明" }]);

  const prMerge = analyzeGhArgs(["pr", "merge", "12", "-b", "合并说明"]);
  expect(prMerge.isOutbound).toBe(true);
  expect(prMerge.inlineTexts).toEqual([{ label: "--body", text: "合并说明" }]);

  const releaseCreate = analyzeGhArgs([
    "release",
    "create",
    "v1.0.0",
    "--notes",
    "发布说明",
    "--notes-file=notes.md",
  ]);
  expect(releaseCreate.isOutbound).toBe(true);
  expect(releaseCreate.inlineTexts).toEqual([{ label: "--notes", text: "发布说明" }]);
  expect(releaseCreate.fileRefs).toEqual([{ label: "--notes-file", pathText: "notes.md" }]);
});

it("准确识别 gh api 写入与 gh gist 命令的字段、文件与标准输入标记", () => {
  const apiWrite = analyzeGhArgs([
    "api",
    "repos/o/r/issues/1/comments",
    "-f",
    "title=hello",
    "-F",
    "body=@comment.md",
    "--input",
    "-",
  ]);
  expect(apiWrite.isOutbound).toBe(true);
  expect(apiWrite.inlineTexts).toEqual([
    { label: "endpoint", text: "repos/o/r/issues/1/comments" },
    { label: "--raw-field", text: "title=hello" },
  ]);
  expect(apiWrite.fileRefs).toEqual([{ label: "-F @文件", pathText: "comment.md" }]);
  expect(apiWrite.readsStdin).toBe(true);

  expect(analyzeGhArgs(["gist", "create"], true).readsStdin).toBe(false);
  expect(analyzeGhArgs(["gist", "create"], false).readsStdin).toBe(true);
  expect(analyzeGhArgs(["gist", "edit", "abc123", "--add", "a.txt"]).fileRefs).toEqual([
    { label: "--add", pathText: "a.txt" },
  ]);
});

it("准确识别 #51 第 9 条边界：-h 混用、连写短参数、api 网址与 -H、release 附件", () => {
  const helpAsTitle = analyzeGhArgs(["issue", "create", "-t", "-h", "-b", "密文"]);
  expect(helpAsTitle.isOutbound).toBe(true);
  expect(helpAsTitle.inlineTexts).toEqual([
    { label: "--title", text: "-h" },
    { label: "--body", text: "密文" },
  ]);

  const helpWithBody = analyzeGhArgs(["issue", "create", "-t", "x", "-h", "-b", "密文"]);
  expect(helpWithBody.isOutbound).toBe(true);
  expect(helpWithBody.inlineTexts).toContainEqual({ label: "--body", text: "密文" });
  expect(analyzeGhArgs(["issue", "create", "-t", "x", "--help=false", "-b", "密文"]).isOutbound).toBe(true);

  const clusterInline = analyzeGhArgs(["pr", "create", "-t", "x", "-db密文内容"]);
  expect(clusterInline.isOutbound).toBe(true);
  expect(clusterInline.inlineTexts).toContainEqual({ label: "--body", text: "密文内容" });

  const clusterFile = analyzeGhArgs(["pr", "create", "-t", "x", "-dF./secret.md"]);
  expect(clusterFile.isOutbound).toBe(true);
  expect(clusterFile.fileRefs).toContainEqual({ label: "--body-file", pathText: "./secret.md" });

  const apiQuery = analyzeGhArgs(["api", "repos/o/r/issues?q=secret"]);
  expect(apiQuery.isOutbound).toBe(true);
  expect(apiQuery.inlineTexts).toContainEqual({ label: "endpoint", text: "repos/o/r/issues?q=secret" });

  const apiHeader = analyzeGhArgs(["api", "repos/o/r/issues", "-H", "X-Custom: secret"]);
  expect(apiHeader.isOutbound).toBe(true);
  expect(apiHeader.inlineTexts).toContainEqual({ label: "--header", text: "X-Custom: secret" });

  const releaseUpload = analyzeGhArgs(["release", "upload", "v1.0.0", "asset.txt#带说明标签"]);
  expect(releaseUpload.isOutbound).toBe(true);
  expect(releaseUpload.fileRefs).toEqual([{ label: "release 附件", pathText: "asset.txt" }]);
  expect(releaseUpload.inlineTexts).toEqual([{ label: "release 附件标签", text: "带说明标签" }]);

  const releaseCreateWithAsset = analyzeGhArgs(["release", "create", "v1.0.0", "dist.txt", "--notes", "说明"]);
  expect(releaseCreateWithAsset.fileRefs).toContainEqual({ label: "release 附件", pathText: "dist.txt" });
});

it("resolvePrivateConfigPath 遵循 ORCA_BOARD_PRIVATE_GITLEAKS 优先、否则默认路径", () => {
  expect(
    resolvePrivateConfigPath({ ORCA_BOARD_PRIVATE_GITLEAKS: "/custom/priv.toml" }, "/fake/home"),
  ).toBe("/custom/priv.toml");
  expect(
    resolvePrivateConfigPath({ ORCA_BOARD_PRIVATE_GITLEAKS: "   " }, "/fake/home"),
  ).toBe("/fake/home/.config/orca-board/gitleaks-private.toml");
  expect(resolvePrivateConfigPath({}, "/fake/home")).toBe(
    "/fake/home/.config/orca-board/gitleaks-private.toml",
  );
});

it("在 PATH 中跳过替身启动脚本和符号链接，找到后面的真 gh，且支持 ORCA_BOARD_REAL_GH", async () => {
  const shimDir = join(tempDir, "shim-bin");
  const linkDir = join(tempDir, "link-bin");
  const realDir = join(tempDir, "real-bin");
  await mkdir(shimDir);
  await mkdir(linkDir);
  await mkdir(realDir);

  const shimBin = join(shimDir, "gh");
  await writeExecutableScript(shimBin, `#!/usr/bin/env bash\nexec node "${SCRIPT_PATH}" "$@"\n`);
  const largeShimDir = join(tempDir, "large-shim-bin");
  await mkdir(largeShimDir);
  await writeExecutableScript(
    join(largeShimDir, "gh"),
    `#!/usr/bin/env bash\n# ${SCRIPT_PATH}\n# ${"p".repeat(5000)}\nexec node "${SCRIPT_PATH}" "$@"\n`,
  );
  await symlink(SCRIPT_PATH, join(linkDir, "gh"));
  const realBin = join(realDir, "gh");
  await writeExecutableScript(realBin, "#!/usr/bin/env bash\necho real-gh\n");

  const pathEnv = [shimDir, largeShimDir, linkDir, realDir].join(delimiter);
  expect(await findRealGhBinary({ env: { PATH: pathEnv } })).toBe(realBin);
  expect(
    await findRealGhBinary({ env: { PATH: pathEnv, ORCA_BOARD_GH_SHIM: shimBin } }),
  ).toBe(realBin);
  expect(
    await findRealGhBinary({ env: { PATH: "", ORCA_BOARD_REAL_GH: realBin } }),
  ).toBe(realBin);
  expect(
    await findRealGhBinary({ env: { PATH: "", ORCA_BOARD_REAL_GH: shimBin } }),
  ).toBeNull();
});

it("交互式发文字不吃掉终端输入，且递归深度超限时中止不调真 gh", async () => {
  let readStdinCalled = false;
  let execCalledWith: {
    readonly binary: string;
    readonly args: readonly string[];
    readonly stdinBytes: Buffer | null;
  } | null = null;

  const baseDeps: GuardDeps = {
    env: {
      ORCA_BOARD_PRIVATE_GITLEAKS: join(tempDir, "fake-private.toml"),
      ORCA_BOARD_GITLEAKS_BIN: join(tempDir, "fake-gitleaks"),
    },
    homeDir: tempDir,
    cwd: tempDir,
    stdinIsTTY: true,
    readStdinBytes: () => {
      readStdinCalled = true;
      return Promise.resolve(Buffer.from("should-not-read"));
    },
    readFileBytes: () => Promise.reject(new Error("unexpected")),
    checkPrivateConfigReadable: () => Promise.resolve(null),
    runGitleaksStdin: () => Promise.resolve({ kind: "clean" }),
    findRealGh: () => Promise.resolve("/usr/bin/gh"),
    execRealGh: (params) => {
      execCalledWith = params;
      return Promise.resolve({ exitCode: 0, signal: null });
    },
  };

  const code = await runGhWrapper(["issue", "create"], baseDeps);
  expect(code).toBe(0);
  expect(readStdinCalled).toBe(false);
  expect(execCalledWith).toEqual({
    binary: "/usr/bin/gh",
    args: ["issue", "create"],
    stdinBytes: null,
  });

  let stderrOut = "";
  execCalledWith = null;
  const loopCode = await runGhWrapper(
    ["issue", "view", "23"],
    { ...baseDeps, env: { ORCA_BOARD_GH_DEPTH: "4" } },
    (t) => {
      stderrOut += t;
    },
  );
  expect(loopCode).toBe(1);
  expect(stderrOut).toContain("递归");
  expect(execCalledWith).toBeNull();
});

it("checkGhInvocation 对绑定项目的 -R/--repo 不一致与未识别子命令直接拒绝", async () => {
  const deps: GuardDeps = {
    env: {
      ORCA_BOARD_PRIVATE_GITLEAKS: join(tempDir, "fake-private.toml"),
      ORCA_BOARD_GITLEAKS_BIN: join(tempDir, "fake-gitleaks"),
    },
    homeDir: tempDir,
    cwd: tempDir,
    boundRepo: "ng-technology-llc/orca-board",
    stdinIsTTY: true,
    readStdinBytes: () => Promise.resolve(Buffer.alloc(0)),
    readFileBytes: () => Promise.reject(new Error("unexpected")),
    checkPrivateConfigReadable: () => Promise.resolve(null),
    runGitleaksStdin: () => Promise.resolve({ kind: "clean" }),
    findRealGh: () => Promise.resolve("/usr/bin/gh"),
    execRealGh: () => Promise.resolve({ exitCode: 0, signal: null }),
  };

  const mismatch = await checkGhInvocation(
    ["issue", "comment", "97", "-R", "other-org/other-repo", "-b", "hello"],
    deps,
  );
  expect(mismatch.action).toBe("deny");

  const envMismatch = await checkGhInvocation(
    ["issue", "comment", "97", "-b", "hello"],
    { ...deps, env: { ...deps.env, GH_REPO: "other-org/other-repo" } },
  );
  expect(envMismatch.action).toBe("deny");

  const unknownSub = await checkGhInvocation(["my-custom-alias", "1", "-b", "hello"], deps);
  expect(unknownSub.action).toBe("deny");

  const matched = await checkGhInvocation(
    ["issue", "comment", "97", "-R", "ng-technology-llc/orca-board", "-b", "hello"],
    deps,
  );
  expect(matched.action).toBe("allow");
});

it("checkGhInvocation 仅在绑定仓库且命令依赖当前目录仓库时调用 checkCwdRemote", async () => {
  let calls = 0;
  const baseDeps: GuardDeps = {
    env: {
      ORCA_BOARD_PRIVATE_GITLEAKS: join(tempDir, "fake-private.toml"),
      ORCA_BOARD_GITLEAKS_BIN: join(tempDir, "fake-gitleaks"),
    },
    homeDir: tempDir,
    cwd: tempDir,
    stdinIsTTY: true,
    readStdinBytes: () => Promise.resolve(Buffer.alloc(0)),
    readFileBytes: () => Promise.reject(new Error("unexpected")),
    checkPrivateConfigReadable: () => Promise.resolve(null),
    checkCwdRemote: () => {
      calls += 1;
      return Promise.resolve("已拦下 gh 命令：当前目录的 git 远端与当前绑定仓库不一致");
    },
    runGitleaksStdin: () => Promise.resolve({ kind: "clean" }),
    findRealGh: () => Promise.resolve("/usr/bin/gh"),
    execRealGh: () => Promise.resolve({ exitCode: 0, signal: null }),
  };
  const boundDeps: GuardDeps = { ...baseDeps, boundRepo: "ng-technology-llc/orca-board" };

  const blocked = await checkGhInvocation(["run", "rerun", "1"], boundDeps);
  expect(blocked.action).toBe("deny");
  expect(calls).toBe(1);

  const explicit = await checkGhInvocation(["run", "rerun", "1", "-R", "ng-technology-llc/orca-board"], boundDeps);
  expect(explicit.action).toBe("allow");
  expect(calls).toBe(1);

  const unbound = await checkGhInvocation(["run", "rerun", "1"], baseDeps);
  expect(unbound.action).toBe("allow");
  expect(calls).toBe(1);
});
