import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  analyzeGhArgs,
  findRealGhBinary,
  resolvePrivateConfigPath,
} from "../../check-outbound-github.ts";
import { writeExecutableScript } from "../../testing/fixtures/executable-script.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const SCRIPT_PATH = join(REPO_ROOT, "tools", "check-outbound-github.ts");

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

  expect(analyzeGhArgs(["api", "repos/o/r/issues/1/comments", "--input", "payload.json"]).fileRefs).toEqual([
    { label: "--input", pathText: "payload.json" },
  ]);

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

it("附件、附件说明和 gist 文件都提取出来，标签写明是什么", () => {
  const attached = analyzeGhArgs(["issue", "comment", "12", "--attach", "./img.png#图片说明"]);
  expect(attached.fileRefs).toEqual([
    // 磁盘上要是有整段同名的文件，gh 发的是那个，所以另一种拆法也要带出来核对。
    { label: "--attach 附件", pathText: "./img.png", longerPathTexts: ["./img.png#图片说明"] },
  ]);
  expect(attached.inlineTexts).toEqual([{ label: "--attach 说明", text: "图片说明" }]);

  const gist = analyzeGhArgs(["gist", "create", "-pd简介", "a.txt"]);
  expect(gist.fileRefs).toEqual([{ label: "gist 文件", pathText: "a.txt" }]);
  expect(gist.inlineTexts).toEqual([{ label: "--desc", text: "简介" }]);
});

it("拒绝理由说清是哪一种情况，并点出具体的参数或仓库", () => {
  const boundRepo = "fake-owner/fake-repo";
  for (const [args, code, ...needles] of [
    [["run", "rerun", "1", "-R", "other/repo"], "repo_mismatch", "other/repo", boundRepo, "不一致"],
    [["run", "rerun", "1", "-R", boundRepo, "-R", "other/repo"], "conflicting_target_repo", "other/repo", "互相冲突"],
    [["run", "rerun", "1", "-R", "not-a-repo"], "invalid_target_repo", "not-a-repo", "格式非法"],
    [["--unknown-global", "run", "rerun", "1"], "unrecognized_global_flag", "--unknown-global", "前置全局参数"],
    [["run", "rerun", "1", "--bogus"], "unrecognized_flag", "--bogus", "未识别的子命令参数"],
    [["foo", "bar"], "unrecognized_subcommand", "foo", "未识别的 gh 子命令"],
  ] as const) {
    const { denied } = analyzeGhArgs(args, true, { boundRepo });
    expect(denied?.code, args.join(" ")).toBe(code);
    for (const needle of ["已拦下", ...needles]) {
      expect(denied?.reason, args.join(" ")).toContain(needle);
    }
  }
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

it("工具文件里写的是现在的仓库地址，不是旧地址", async () => {
  const oldRepo = ["ng-technology-llc", "orca-board"].join("/");
  for (const file of ["tools/check-pr-guard.ts", "tools/eslint-rules/core/rule-creator.ts"]) {
    const text = await readFile(join(REPO_ROOT, file), "utf8");
    expect(text, file).not.toContain(oldRepo);
    expect(text, file).toContain("ng-organization/orca-board");
  }
});
