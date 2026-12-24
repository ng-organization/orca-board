import { chmod, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  captureReadOnlyGitText,
  extractGitRangeContent,
  extractPrePushFiles,
  scanContentItems,
  scanVirtualFiles,
} from "../index.ts";
import {
  FAKE_PRIV_ASCII,
  buildFakeBearerToken,
  buildFakeGitHubToken,
  buildFakeStripeKey,
  createLeakScanTestFixture,
  findLeakedPlaintext,
  runTestGit,
  type LeakScanTestFixture,
} from "./leak-scan.e2e-helper.ts";

const FAKE_PRIV_CN = ["内部", "测试", "代号甲"].join("");
const ZERO_SHA = "0".repeat(40);

let fx: LeakScanTestFixture;

beforeEach(async () => {
  fx = await createLeakScanTestFixture(FAKE_PRIV_CN);
});

afterEach(async () => {
  await fx.cleanup();
});

const bypassPaths = [
  "fixture.bin",
  "assets/avatar.png",
  "assets/photo.jpg",
  "assets/icon.svg",
  "docs/manual.pdf",
  "dist/bundle.zip",
  "gitleaks.toml",
  "sub/.gitleaks.toml",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "go.sum",
  "node_modules/pkg/index.js",
];

it.each(bypassPaths)("审查 #1：默认路径豁免表中的后缀/目录与 gitleaks.toml/sub/.gitleaks.toml 均必须拦下默认密钥：%s", async (relPath) => {
  const fakeToken = buildFakeGitHubToken();
  const bytes = relPath.endsWith(".bin")
    ? Buffer.concat([Buffer.from([0x00, 0x01]), Buffer.from(`token=${fakeToken}\n`, "utf8")])
    : Buffer.from(`token=${fakeToken}\n`, "utf8");
  const res = await scanContentItems({
    items: [{ locationPrefix: "file", relPath, bytes }],
    env: { PATH: process.env["PATH"] },
    gitleaksBin: "gitleaks",
  });
  expect(res.kind, relPath).toBe("leaks");
  expect(findLeakedPlaintext(res, [fakeToken]), relPath).toBeNull();
});

it("审查 #2：带后缀路径含 Stripe 密钥必拦，且任意场景下 location 均不回显原始路径或引用名", async () => {
  const fakeStripe = buildFakeStripeKey();
  const fakeToken = buildFakeGitHubToken();

  const stripePathRes = await scanContentItems({
    items: [{ locationPrefix: "doc", relPath: `docs/${fakeStripe}.txt`, text: "clean\n" }],
    env: { PATH: process.env["PATH"] },
    gitleaksBin: "gitleaks",
  });
  expect(stripePathRes.kind).toBe("leaks");
  expect(findLeakedPlaintext(stripePathRes, [fakeStripe])).toBeNull();

  const noPrivRes = await scanContentItems({
    items: [
      { locationPrefix: "doc", relPath: `docs/${FAKE_PRIV_ASCII}.txt`, text: `token=${fakeToken}\n` },
    ],
    env: { PATH: process.env["PATH"] },
    gitleaksBin: "gitleaks",
  });
  expect(noPrivRes.kind).toBe("leaks");
  expect(findLeakedPlaintext(noPrivRes, [fakeToken, FAKE_PRIV_ASCII])).toBeNull();

  const { repoDir } = await fx.initRepoWithBase();
  const cleanBlobPath = join(fx.tempDir, "clean-blob.txt");
  await writeFile(cleanBlobPath, "clean\n", "utf8");
  const cleanBlobSha = (await runTestGit(repoDir, ["hash-object", "-w", cleanBlobPath])).stdout.trim();
  const secretBlobPath = join(fx.tempDir, "secret-blob.txt");
  await writeFile(secretBlobPath, `token=${fakeToken}\n`, "utf8");
  const secretBlobSha = (await runTestGit(repoDir, ["hash-object", "-w", secretBlobPath])).stdout.trim();
  const treeSha = (await runTestGit(repoDir, ["rev-parse", "HEAD^{tree}"])).stdout.trim();

  for (const [label, refName, targetSha] of [
    ["secret blob ref", `refs/tags/blob-${FAKE_PRIV_ASCII}`, secretBlobSha],
    ["clean blob ref", `refs/tags/blob-${FAKE_PRIV_ASCII}`, cleanBlobSha],
    ["clean tree ref", `refs/tags/tree-${FAKE_PRIV_ASCII}`, treeSha],
  ] as const) {
    const extracted = await extractPrePushFiles({
      updates: [{ localRef: refName, localSha: targetSha, remoteRef: refName, remoteSha: ZERO_SHA }],
      gitBin: "git",
      cwd: repoDir,
      env: { PATH: process.env["PATH"] },
    });
    expect(extracted.ok, label).toBe(true);
    if (!extracted.ok) return;
    const scanRes = await scanVirtualFiles({
      files: extracted.files,
      env: { PATH: process.env["PATH"] },
      gitleaksBin: "gitleaks",
      privateConfigPath: fx.privateConfigPath,
    });
    expect(scanRes.kind, label).toBe("leaks");
    expect(findLeakedPlaintext(scanRes, [fakeToken, FAKE_PRIV_ASCII]), label).toBeNull();
  }
});

it("审查 #3a：轻量标签与分支引用名（含 revArgs: [] 纯标签提取）必拦且不泄露原文", async () => {
  const fakeToken = buildFakeGitHubToken();
  const { repoDir, baseSha } = await fx.initRepoWithBase();

  expect((await runTestGit(repoDir, ["tag", `rel-${fakeToken}`, baseSha])).code).toBe(0);
  const lightRange = await extractGitRangeContent({
    gitBin: "git",
    cwd: repoDir,
    env: { PATH: process.env["PATH"] },
    revArgs: [],
    tags: [{ refName: `refs/tags/rel-${fakeToken}`, sha: baseSha }],
  });
  expect(lightRange.ok).toBe(true);
  if (!lightRange.ok) return;
  const lightScan = await scanVirtualFiles({
    files: lightRange.virtualFiles,
    env: { PATH: process.env["PATH"] },
    gitleaksBin: "gitleaks",
    privateConfigPath: fx.privateConfigPath,
  });
  expect(lightScan.kind).toBe("leaks");
  expect(findLeakedPlaintext(lightScan, [fakeToken])).toBeNull();

  const branchRef = `refs/heads/feat-host_${FAKE_PRIV_ASCII}_prod`;
  const branchPrePush = await extractPrePushFiles({
    updates: [{ localRef: branchRef, localSha: baseSha, remoteRef: branchRef, remoteSha: baseSha }],
    gitBin: "git",
    cwd: repoDir,
    env: { PATH: process.env["PATH"] },
  });
  expect(branchPrePush.ok).toBe(true);
  if (!branchPrePush.ok) return;
  const branchScan = await scanVirtualFiles({
    files: branchPrePush.files,
    env: { PATH: process.env["PATH"] },
    gitleaksBin: "gitleaks",
    privateConfigPath: fx.privateConfigPath,
  });
  expect(branchScan.kind).toBe("leaks");
  expect(findLeakedPlaintext(branchScan, [FAKE_PRIV_ASCII])).toBeNull();
});

it("审查 #3b：嵌套附注标签（外层干净 -> 内层含密钥）循环剥离到底且必拦", async () => {
  const fakeToken = buildFakeGitHubToken();
  const { repoDir, baseSha } = await fx.initRepoWithBase();
  expect((await runTestGit(repoDir, ["tag", "-a", "inner-tag", "-m", `secret ${fakeToken}`, baseSha])).code).toBe(0);
  expect((await runTestGit(repoDir, ["tag", "-a", "outer-tag", "-m", "clean outer", "inner-tag"])).code).toBe(0);
  const outerSha = (await runTestGit(repoDir, ["rev-parse", "outer-tag"])).stdout.trim();

  const nestedRange = await extractGitRangeContent({
    gitBin: "git",
    cwd: repoDir,
    env: { PATH: process.env["PATH"] },
    revArgs: [],
    tags: [{ refName: "refs/tags/outer-tag", sha: outerSha }],
  });
  expect(nestedRange.ok).toBe(true);
  if (!nestedRange.ok) return;
  expect(nestedRange.tags).toHaveLength(2);
  const nestedScan = await scanVirtualFiles({
    files: nestedRange.virtualFiles,
    env: { PATH: process.env["PATH"] },
    gitleaksBin: "gitleaks",
    privateConfigPath: fx.privateConfigPath,
  });
  expect(nestedScan.kind).toBe("leaks");
  expect(findLeakedPlaintext(nestedScan, [fakeToken])).toBeNull();
});

it("审查 #4：无 BOM 中文 UTF-16LE/BE 与前带 3 字节二进制头 + UTF-16LE BOM 均须拦下中文私人词", async () => {
  const noBomCnLe = Buffer.from(FAKE_PRIV_CN, "utf16le");
  const noBomCnBe = Buffer.from(FAKE_PRIV_CN, "utf16le");
  noBomCnBe.swap16();
  const oddHeadUtf16 = Buffer.concat([
    Buffer.from([0xde, 0xad, 0xbe]),
    Buffer.from([0xff, 0xfe]),
    Buffer.from(FAKE_PRIV_CN, "utf16le"),
  ]);

  for (const [label, bytes] of [
    ["no-bom UTF-16LE CN", noBomCnLe],
    ["no-bom UTF-16BE CN", noBomCnBe],
    ["3-byte header + UTF-16LE BOM CN", oddHeadUtf16],
  ] as const) {
    const res = await scanContentItems({
      items: [{ locationPrefix: "doc", relPath: "sample.bin", bytes }],
      env: { PATH: process.env["PATH"] },
      gitleaksBin: "gitleaks",
      privateConfigPath: fx.privateConfigPath,
    });
    expect(res.kind, label).toBe("leaks");
    expect(findLeakedPlaintext(res, [FAKE_PRIV_CN]), label).toBeNull();
  }
});

it("审查 #5：分两次提交拼成的跨行 curl 鉴权头在 extractPrePushFiles 下必拦", async () => {
  const fakeBearer = buildFakeBearerToken();
  const { repoDir } = await fx.initRepoWithBase();
  const skeleton = [
    "curl https://example.com \\",
    "  -X POST \\",
    '  -H "Accept: application/json" \\',
  ].join("\n");
  const commit1Sha = await fx.commitFile(repoDir, "req.sh", `${skeleton}\n`, "add curl skeleton");
  const commit2Sha = await fx.commitFile(
    repoDir,
    "req.sh",
    `${skeleton}\n  -H "Authorization: Bearer ${fakeBearer}"\n`,
    "append auth header",
  );

  const extracted = await extractPrePushFiles({
    updates: [
      { localRef: "refs/heads/main", localSha: commit2Sha, remoteRef: "refs/heads/main", remoteSha: commit1Sha },
    ],
    gitBin: "git",
    cwd: repoDir,
    env: { PATH: process.env["PATH"] },
  });
  expect(extracted.ok).toBe(true);
  if (!extracted.ok) return;
  const scanRes = await scanVirtualFiles({
    files: extracted.files,
    env: { PATH: process.env["PATH"] },
    gitleaksBin: "gitleaks",
    privateConfigPath: fx.privateConfigPath,
  });
  expect(scanRes.kind).toBe("leaks");
  if (scanRes.kind !== "leaks") return;
  expect(scanRes.findings.some((f) => f.ruleId === "curl-auth-header")).toBe(true);
  expect(findLeakedPlaintext(scanRes, [fakeBearer])).toBeNull();
});

it("审查 #6：仓库本地配置恶意 diff.external 不会被执行，且子进程超时生效", async () => {
  const { repoDir } = await fx.initRepoWithBase();
  const markerPath = join(fx.tempDir, "pwned.txt");
  const evilScript = join(fx.tempDir, "evil-diff.sh");
  await writeFile(evilScript, `#!/usr/bin/env bash\necho pwn > "${markerPath}"\n`, "utf8");
  await chmod(evilScript, 0o755);
  expect((await runTestGit(repoDir, ["config", "diff.external", evilScript])).code).toBe(0);

  await fx.commitFile(repoDir, "README.md", "updated\n", "update readme");
  const diffRes = await captureReadOnlyGitText(
    "git",
    ["diff", "HEAD~1", "HEAD"],
    repoDir,
    { PATH: process.env["PATH"] },
  );
  expect(diffRes.exitCode).toBe(0);
  await expect(stat(markerPath)).rejects.toThrow();

  const slowGit = join(fx.tempDir, "slow-git.sh");
  await writeFile(slowGit, "#!/usr/bin/env bash\nsleep 5\n", "utf8");
  await chmod(slowGit, 0o755);
  const timeoutRes = await captureReadOnlyGitText(
    slowGit,
    ["--version"],
    repoDir,
    { PATH: process.env["PATH"] },
    { timeoutMs: 100 },
  );
  expect(timeoutRes.exitCode).toBe(124);
  expect(timeoutRes.stderr).toContain("timed out");
});
