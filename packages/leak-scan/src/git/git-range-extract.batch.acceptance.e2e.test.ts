import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { extractGitRangeContent, scanVirtualFiles } from "../index.ts";
import {
  ANNOTATED_TAG_REF,
  FAKE_SECRETS,
  GARBLED_LATIN1_TEXT,
  GBK_DECODED_LINE,
  LIGHTWEIGHT_TAG_REF,
  NEWLINE_SPACE_PATH,
  PLAIN_UTF8_TEXT,
  RENAMED_NEW_PATH,
  RENAMED_OLD_PATH,
  SECRET_AUTHOR_EMAIL,
  SECRET_AUTHOR_NAME,
  SECRET_FILE_PATH,
  SHARED_BLOB_CONTENT,
  SUBMODULE_PATH,
  createComplexRepoFixture,
  createFakeGitWrapper,
  createSimpleRepoFixture,
  deleteLooseObject,
  writeEmptyPrivateConfig,
  writeFakeSecretsGitleaksConfig,
  type ComplexRepoFixture,
  type FakeGitMode,
  type SimpleRepoFixture,
} from "./git-range-extract.batch-test-fixture.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function useComplexRepo(): ComplexRepoFixture {
  const fx = createComplexRepoFixture();
  cleanups.push(fx.cleanup);
  return fx;
}

function useSimpleRepo(): SimpleRepoFixture {
  const fx = createSimpleRepoFixture();
  cleanups.push(fx.cleanup);
  return fx;
}

function requireSuccess(res: Awaited<ReturnType<typeof extractGitRangeContent>>): Extract<Awaited<ReturnType<typeof extractGitRangeContent>>, { readonly ok: true }> {
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(`expected ok=true, got ${res.code}: ${res.message}`);
  return res;
}

function requireFailure(res: Awaited<ReturnType<typeof extractGitRangeContent>>): Extract<Awaited<ReturnType<typeof extractGitRangeContent>>, { readonly ok: false }> {
  expect(res.ok).toBe(false);
  if (res.ok) throw new Error("expected ok=false, got ok=true");
  return res;
}

describe("复杂仓库全要素一致性与假密钥全位置覆盖", () => {
  it("包含 root、空提交、改名、换行空格路径、子模块、重复 blob、合并提交、双编码说明、注释与轻量标签的完整不变量", async () => {
    const fx = useComplexRepo();
    const res = requireSuccess(
      await extractGitRangeContent({
        gitBin: fx.realGitBin,
        cwd: fx.repoDir,
        env: fx.env,
        revArgs: [fx.shas.gbk],
        tags: [
          { refName: ANNOTATED_TAG_REF, sha: fx.shas.annotatedTag },
          { refName: LIGHTWEIGHT_TAG_REF, sha: fx.shas.gbk },
        ],
        refNames: ["refs/heads/main"],
      }),
    );

    const commitShas = res.commits.map((c) => c.sha);
    expect(commitShas).toHaveLength(9);
    expect(commitShas[0]).toBe(fx.shas.root);
    expect(commitShas[1]).toBe(fx.shas.empty);
    expect(commitShas).toContain(fx.shas.specialAndRename);
    expect(commitShas).toContain(fx.shas.dupAndSubmod);
    expect(commitShas).toContain(fx.shas.parentA);
    expect(commitShas).toContain(fx.shas.parentB);
    expect(commitShas.slice(-3)).toEqual([fx.shas.merge, fx.shas.garbled, fx.shas.gbk]);

    const bySha = new Map(res.commits.map((c) => [c.sha, c]));

    const rootCommit = bySha.get(fx.shas.root);
    expect(rootCommit?.parents).toEqual([]);
    expect(rootCommit?.changedFiles.map((f) => [f.status, f.path, f.blobSha])).toEqual([
      ["A", RENAMED_OLD_PATH, rootCommit?.changedFiles[0]?.blobSha],
      ["A", "root.txt", fx.shas.sharedBlob],
    ]);

    const emptyCommit = bySha.get(fx.shas.empty);
    expect(emptyCommit?.parents).toEqual([fx.shas.root]);
    expect(emptyCommit?.changedFiles).toEqual([]);

    const specialCommit = bySha.get(fx.shas.specialAndRename);
    expect(specialCommit?.authorName).toBe(SECRET_AUTHOR_NAME);
    expect(specialCommit?.authorEmail).toBe(SECRET_AUTHOR_EMAIL);
    expect(specialCommit?.committerName).toBe("Test User");
    expect(specialCommit?.committerEmail).toBe("test@example.invalid");
    expect(specialCommit?.message).toBe(`rename and secrets ${FAKE_SECRETS.msg}\n`);
    expect(specialCommit?.changedFiles.map((f) => [f.status, f.oldPath, f.path])).toEqual([
      ["R", RENAMED_OLD_PATH, RENAMED_NEW_PATH],
      ["A", undefined, NEWLINE_SPACE_PATH],
      ["A", undefined, SECRET_FILE_PATH],
      ["A", undefined, "dup-a.txt"],
    ]);

    const dupCommit = bySha.get(fx.shas.dupAndSubmod);
    const submodEntry = dupCommit?.changedFiles.find((f) => f.path === SUBMODULE_PATH);
    expect(submodEntry).toEqual({
      status: "A",
      path: SUBMODULE_PATH,
      oldMode: "000000",
      newMode: "160000",
    });
    const submodVf = res.virtualFiles.find((vf) => vf.relPath === SUBMODULE_PATH);
    expect(submodVf?.lines).toEqual([]);

    const sharedOccurrences = res.commits.flatMap((c) =>
      c.changedFiles.filter((f) => f.blobSha === fx.shas.sharedBlob),
    );
    expect(sharedOccurrences.map((f) => f.path)).toEqual(["root.txt", "dup-a.txt", "dup-b.txt"]);
    for (const occ of sharedOccurrences) {
      expect(occ.sizeBytes).toBe(Buffer.byteLength(SHARED_BLOB_CONTENT, "utf8"));
      expect(occ.isBinary).toBe(false);
      expect(occ.bytes?.toString("utf8")).toBe(SHARED_BLOB_CONTENT);
    }

    const expectedTotalBytes = res.commits
      .flatMap((c) => c.changedFiles)
      .reduce((sum, f) => sum + (f.sizeBytes ?? 0), 0);
    expect(res.totalFileBytes).toBe(expectedTotalBytes);

    const mergeCommit = bySha.get(fx.shas.merge);
    expect(mergeCommit?.parents).toEqual([fx.shas.parentA, fx.shas.parentB]);
    const mergePaths = mergeCommit?.changedFiles.map((f) => [f.status, f.path]) ?? [];
    expect(mergePaths).toEqual([
      ["A", "merge-only-b.txt"],
      ["M", "merge-shared.txt"],
      ["A", "merge-only-a.txt"],
    ]);

    const garbledCommit = bySha.get(fx.shas.garbled);
    expect(garbledCommit?.message).toBe(GARBLED_LATIN1_TEXT);
    const gbkCommit = bySha.get(fx.shas.gbk);
    expect(gbkCommit?.message).toBe(`${GBK_DECODED_LINE}\n`);

    expect(res.tags).toHaveLength(1);
    expect(res.tags[0]?.refName).toBe(ANNOTATED_TAG_REF);
    expect(res.tags[0]?.sha).toBe(fx.shas.annotatedTag);
    expect(res.tags[0]?.content).toContain(FAKE_SECRETS.tag);

    const refNamesVf = res.virtualFiles.find((vf) => vf.locationPrefix === "ref names");
    expect(refNamesVf?.lines.map((l) => l.text)).toEqual([
      "refs/heads/main",
      ANNOTATED_TAG_REF,
      LIGHTWEIGHT_TAG_REF,
    ]);

    const garbledIndex = commitShas.indexOf(fx.shas.garbled) + 1;
    const garbledMetaVfs = res.virtualFiles.filter(
      (vf) => vf.locationPrefix === `commit #${String(garbledIndex)} (${fx.shas.garbled.slice(0, 8)}) metadata`,
    );
    const garbledReadings = garbledMetaVfs.map((vf) =>
      vf.lines.filter((l) => l.location.includes("message line")).map((l) => l.text),
    );
    expect(garbledReadings).toEqual([[PLAIN_UTF8_TEXT], [GARBLED_LATIN1_TEXT]]);

    const gbkIndex = commitShas.indexOf(fx.shas.gbk) + 1;
    const gbkMetaVfs = res.virtualFiles.filter(
      (vf) => vf.locationPrefix === `commit #${String(gbkIndex)} (${fx.shas.gbk.slice(0, 8)}) metadata`,
    );
    const gbkMessageTexts = gbkMetaVfs.flatMap((vf) =>
      vf.lines.filter((l) => l.location.includes("message line")).map((l) => l.text),
    );
    expect(gbkMessageTexts).toContain(GBK_DECODED_LINE);
    expect(gbkMetaVfs.length).toBeGreaterThanOrEqual(2);
  });

  it("切换 i18n.logOutputEncoding 为 UTF-8 后仍保留 git log 与对象编码两遍阅读", async () => {
    const fx = useComplexRepo();
    fx.setLogOutputEncoding("UTF-8");
    const res = requireSuccess(
      await extractGitRangeContent({
        gitBin: fx.realGitBin,
        cwd: fx.repoDir,
        env: fx.env,
        revArgs: [`${fx.shas.merge}..${fx.shas.gbk}`],
      }),
    );

    const garbledMetaVfs = res.virtualFiles.filter(
      (vf) => vf.locationPrefix === `commit #1 (${fx.shas.garbled.slice(0, 8)}) metadata`,
    );
    const garbledReadings = garbledMetaVfs.map((vf) =>
      vf.lines.filter((l) => l.location.includes("message line")).map((l) => l.text),
    );
    expect(garbledReadings).toEqual([[GARBLED_LATIN1_TEXT], [GARBLED_LATIN1_TEXT]]);

    const gbkMetaVfs = res.virtualFiles.filter(
      (vf) => vf.locationPrefix === `commit #2 (${fx.shas.gbk.slice(0, 8)}) metadata`,
    );
    const gbkMessageTexts = gbkMetaVfs.flatMap((vf) =>
      vf.lines.filter((l) => l.location.includes("message line")).map((l) => l.text),
    );
    expect(gbkMessageTexts).toContain(GBK_DECODED_LINE);
    expect(gbkMetaVfs.length).toBeGreaterThanOrEqual(2);
  });

  it("6 个位置各埋的假密钥在 virtualFiles 里全部存在且经 scanVirtualFiles 全部抓到", async () => {
    const fx = useComplexRepo();
    const res = requireSuccess(
      await extractGitRangeContent({
        gitBin: fx.realGitBin,
        cwd: fx.repoDir,
        env: fx.env,
        revArgs: [fx.shas.gbk],
        tags: [{ refName: ANNOTATED_TAG_REF, sha: fx.shas.annotatedTag }],
      }),
    );

    const allTexts = res.virtualFiles.flatMap((vf) => vf.lines.map((l) => l.text)).join("\n");
    const allPaths = res.virtualFiles.map((vf) => vf.relPath ?? "").join("\n");
    expect(allTexts).toContain(FAKE_SECRETS.msg);
    expect(allTexts).toContain(FAKE_SECRETS.author);
    expect(allPaths).toContain(FAKE_SECRETS.path);
    expect(allPaths).toContain(FAKE_SECRETS.renamed);
    expect(allTexts).toContain(FAKE_SECRETS.body);
    expect(allTexts).toContain(FAKE_SECRETS.tag);

    const customConfig = writeFakeSecretsGitleaksConfig(fx.tempDir);
    const privateConfig = writeEmptyPrivateConfig(fx.tempDir);
    const scanRes = await scanVirtualFiles({
      files: res.virtualFiles,
      env: { PATH: process.env["PATH"] },
      gitleaksBin: "gitleaks",
      defaultConfigPath: customConfig,
      privateConfigPath: privateConfig,
    });
    expect(scanRes.kind).toBe("leaks");
    if (scanRes.kind !== "leaks") throw new Error(`expected leaks, got ${scanRes.kind}`);
    const hitRuleIds = new Set(scanRes.findings.map((f) => f.ruleId));
    for (const key of Object.keys(FAKE_SECRETS)) {
      expect(hitRuleIds.has(`fake-1578-${key}`)).toBe(true);
    }
  });
});

describe("三个上限判法、先后顺序、报错格式与边界值", () => {
  it("超 maxCommits 优先返回 max_commits 且等于上限放行", async () => {
    const fx = useSimpleRepo();
    const fail = requireFailure(
      await extractGitRangeContent({
        gitBin: fx.realGitBin,
        cwd: fx.repoDir,
        env: fx.env,
        revArgs: [fx.shas[2]],
        limits: { maxCommits: 2, maxFileBytes: 1, maxTotalBytes: 1 },
      }),
    );
    expect(fail.code).toBe("limit_exceeded");
    expect(fail.limitKind).toBe("max_commits");
    expect(fail.message).toBe("commit count exceeds maxCommits (3 > 2)");

    const ok = requireSuccess(
      await extractGitRangeContent({
        gitBin: fx.realGitBin,
        cwd: fx.repoDir,
        env: fx.env,
        revArgs: [fx.shas[2]],
        limits: { maxCommits: 3 },
      }),
    );
    expect(ok.commits).toHaveLength(3);
  });

  it("同时超 maxFileBytes 与 maxTotalBytes 时优先报 max_file_bytes 且等于上限放行", async () => {
    const fx = useSimpleRepo();
    const bigSize = fx.blobSizes[1];
    const bigShortSha = fx.blobShas[1].slice(0, 8);
    const sameFileFail = requireFailure(
      await extractGitRangeContent({
        gitBin: fx.realGitBin,
        cwd: fx.repoDir,
        env: fx.env,
        revArgs: [`${fx.shas[0]}..${fx.shas[1]}`],
        limits: { maxFileBytes: bigSize - 1, maxTotalBytes: 1 },
      }),
    );
    expect(sameFileFail.code).toBe("limit_exceeded");
    expect(sameFileFail.limitKind).toBe("max_file_bytes");
    expect(sameFileFail.message).toBe(
      `blob ${bigShortSha} exceeds maxFileBytes (${String(bigSize)} > ${String(bigSize - 1)})`,
    );

    const exact = requireSuccess(
      await extractGitRangeContent({
        gitBin: fx.realGitBin,
        cwd: fx.repoDir,
        env: fx.env,
        revArgs: [fx.shas[2]],
        limits: { maxFileBytes: bigSize },
      }),
    );
    expect(exact.commits).toHaveLength(3);
  });

  it("累计字节超 maxTotalBytes 时报 max_total_bytes（含重复 blob 累加）且等于上限放行", async () => {
    const fx = useSimpleRepo();
    const total = fx.blobSizes[0] + fx.blobSizes[1] + fx.blobSizes[2];
    const fail = requireFailure(
      await extractGitRangeContent({
        gitBin: fx.realGitBin,
        cwd: fx.repoDir,
        env: fx.env,
        revArgs: [fx.shas[2]],
        limits: { maxFileBytes: fx.blobSizes[1], maxTotalBytes: total - 1 },
      }),
    );
    expect(fail.code).toBe("limit_exceeded");
    expect(fail.limitKind).toBe("max_total_bytes");
    expect(fail.message).toBe(
      `total extracted bytes exceed maxTotalBytes (${String(total)} > ${String(total - 1)})`,
    );

    const exact = requireSuccess(
      await extractGitRangeContent({
        gitBin: fx.realGitBin,
        cwd: fx.repoDir,
        env: fx.env,
        revArgs: [fx.shas[2]],
        limits: { maxFileBytes: fx.blobSizes[1], maxTotalBytes: total },
      }),
    );
    expect(exact.totalFileBytes).toBe(total);
  });
});

describe("缺对象与 git 批量输出异常必须整次失败", () => {
  it("真实仓库缺失松散 blob 对象时返回 git_error", async () => {
    const fx = useSimpleRepo();
    deleteLooseObject(fx.repoDir, fx.blobShas[1]);
    const fail = requireFailure(
      await extractGitRangeContent({
        gitBin: fx.realGitBin,
        cwd: fx.repoDir,
        env: fx.env,
        revArgs: [fx.shas[2]],
      }),
    );
    expect(fail.code).toBe("git_error");
  });

  it.each<FakeGitMode>([
    "batch_exit_error",
    "batch_drop_one",
    "batch_wrong_type",
    "batch_missing_type",
    "batch_truncate",
  ])("cat-file --batch 异常 (%s) 必须整次失败（现行应绿）", async (mode) => {
    const fx = useSimpleRepo();
    const wrapper = createFakeGitWrapper(fx.tempDir, fx.realGitBin, fx.env, mode);
    const fail = requireFailure(
      await extractGitRangeContent({
        gitBin: wrapper.gitBin,
        cwd: fx.repoDir,
        env: wrapper.env,
        revArgs: [fx.shas[2]],
      }),
    );
    expect(fail.code).toBe("git_error");
  });

  it("cat-file --batch 多吐一个对象必须整次失败（新实现必过，现行 splitBatchObjects 未查多余尾巴）", async () => {
    const fx = useSimpleRepo();
    const wrapper = createFakeGitWrapper(fx.tempDir, fx.realGitBin, fx.env, "batch_extra_one");
    const fail = requireFailure(
      await extractGitRangeContent({
        gitBin: wrapper.gitBin,
        cwd: fx.repoDir,
        env: wrapper.env,
        revArgs: [fx.shas[2]],
      }),
    );
    expect(fail.code).toBe("git_error");
  });

  it.each<FakeGitMode>([
    "batch_check_exit_error",
    "batch_check_drop_one",
    "batch_check_missing",
  ])("cat-file --batch-check 异常 (%s) 必须整次失败且确实走批处理（新实现必过，现行未用 --batch-check）", async (mode) => {
    const fx = useSimpleRepo();
    const wrapper = createFakeGitWrapper(fx.tempDir, fx.realGitBin, fx.env, mode);
    const fail = requireFailure(
      await extractGitRangeContent({
        gitBin: wrapper.gitBin,
        cwd: fx.repoDir,
        env: wrapper.env,
        revArgs: [fx.shas[2]],
      }),
    );
    expect(fail.code).toBe("git_error");
    const callLog = readFileSync(wrapper.logFile, "utf8");
    expect(callLog).toContain("--batch-check");
  });

  it.each<FakeGitMode>([
    "diff_tree_garbage",
    "diff_tree_misaligned",
    "diff_tree_no_commit_id",
  ])("diff-tree --stdin 异常 (%s) 必须报错不跳过（新实现必过，现行未用 diff-tree --stdin）", async (mode) => {
    const fx = useSimpleRepo();
    const wrapper = createFakeGitWrapper(fx.tempDir, fx.realGitBin, fx.env, mode);
    const fail = requireFailure(
      await extractGitRangeContent({
        gitBin: wrapper.gitBin,
        cwd: fx.repoDir,
        env: wrapper.env,
        revArgs: [fx.shas[2]],
      }),
    );
    expect(fail.code).toBe("git_error");
    const callLog = readFileSync(wrapper.logFile, "utf8");
    expect(callLog).toMatch(/diff-tree.*--stdin/u);
  });

  it.each<FakeGitMode>([
    "log_bad_fields",
    "log_drop_one",
  ])("git log --no-walk=unsorted --stdin 异常 (%s) 必须报错（新实现必过，现行未用批量 log）", async (mode) => {
    const fx = useSimpleRepo();
    const wrapper = createFakeGitWrapper(fx.tempDir, fx.realGitBin, fx.env, mode);
    const fail = requireFailure(
      await extractGitRangeContent({
        gitBin: wrapper.gitBin,
        cwd: fx.repoDir,
        env: wrapper.env,
        revArgs: [fx.shas[2]],
      }),
    );
    expect(fail.code).toBe("git_error");
    const callLog = readFileSync(wrapper.logFile, "utf8");
    expect(callLog).toMatch(/log.*--no-walk=unsorted.*--stdin/u);
  });
});
