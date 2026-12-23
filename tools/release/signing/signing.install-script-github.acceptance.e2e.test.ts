// #965 验收预写（第 1 条，release:sign --tag 与 release.yml 部分）：在隔离的测试预发布标签上把 install.sh 端到端发出去。
// 约定（照此实现）：
// - runReleaseSignGitHubTag 要求草稿 Release 带 install.sh（缺了就拒绝盖章，报错点名 install.sh，不问密码、不上传、不公开），
//   对 install.sh 也做构建来源核验；盖章后经现有 uploadSignature 注入口逐个上传 install.sh.sig 与 release-manifest.sig.json，
//   全部上传完才公开。install.sh.sig 的格式约定见 signing.install-script.acceptance.e2e.test.ts。
// - .github/workflows/release.yml 的 publish 作业把 dist-release/install.sh 一起做来源证明并挂进草稿 Release。
// GitHub 全部假注入，不发真实网络请求；发版标签只建在借用本仓库对象的临时 git 仓库里（GitHub 侧标成预发布），不动真实仓库。
// 考的是 install.sh 的字节、签名、上传和公开顺序，跟应用目录里装了什么无关，所以打包和盖章前核对共用一份轻量应用目录（#1167）；
// 真构建加盖章前核对由 packaging.e2e.test.ts 守着。
import { readFile, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  RELEASE_CHECKSUMS_FILENAME,
  RELEASE_MANIFEST_FILENAME,
  RELEASE_SIGNATURE_FILENAME,
  RELEASE_TARGETS,
  formatReleaseArchiveFilename,
} from "@orca-board/contract";
import { afterAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { clonePackedReleaseDir, type PackedReleaseFixture } from "../packaging/release-fixture.e2e-helper.ts";
import {
  INSTALL_SCRIPT_FILENAME,
  INSTALL_SCRIPT_REPO_PATH,
  INSTALL_SCRIPT_SIGNATURE_FILENAME,
  STRICT_DETACHED_SIGNATURE,
  createPackedFixtureLoader,
  createTaggedRepoForHead,
  inspectDetachedSignature,
  manifestSignatureVerifies,
  readCommitBlobBytes,
  readPublicKeyFile,
  removeAll,
} from "./install-script-signature.e2e-helper.ts";
import { lightStageApp } from "./light-release.integration-helper.ts";
import { runReleaseSignGitHubTag } from "./sign-github.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const RELEASE_WORKFLOW_PATH = ".github/workflows/release.yml";
const TEST_PASSPHRASE = "acceptance-965-install-script-github-pass";
const RELEASE_VERSION = "0.0.1";
const RELEASE_TAG = `v${RELEASE_VERSION}`;
const FAKE_GITHUB_REPO = "acceptance-owner/acceptance-965-repo";
const FAKE_GITHUB_RELEASES_URL_PREFIX = `https://api.github.com/repos/${FAKE_GITHUB_REPO}/releases`;
const ARCHIVE_FILENAMES = RELEASE_TARGETS.map((t) => formatReleaseArchiveFilename(RELEASE_VERSION, t));

const fixtureDirs: string[] = [];
const packedFixture = createPackedFixtureLoader({ repoRoot: REPO_ROOT, passphrase: TEST_PASSPHRASE, version: RELEASE_VERSION, bucket: fixtureDirs });
const getPackedFixture = packedFixture.get;
let taggedRepoPromise: Promise<string> | undefined;

afterAll(async () => {
  packedFixture.reset();
  taggedRepoPromise = undefined;
  await removeAll(fixtureDirs);
});

function getTaggedRepoDir(headSha: string): Promise<string> {
  taggedRepoPromise ??= createTaggedRepoForHead({ repoRoot: REPO_ROOT, headSha, tag: RELEASE_TAG, bucket: fixtureDirs });
  return taggedRepoPromise;
}

function buildFakeReleasesFetch(assetNames: readonly string[]): typeof fetch {
  const body = JSON.stringify([
    {
      tag_name: RELEASE_TAG,
      draft: true,
      prerelease: true,
      assets: assetNames.map((name) => ({ name, browser_download_url: `https://example.invalid/assets/${name}` })),
    },
  ]);
  return (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const matched = url.startsWith(FAKE_GITHUB_RELEASES_URL_PREFIX);
    return Promise.resolve(matched ? new Response(body, { status: 200 }) : new Response("not found", { status: 404 }));
  };
}

function assertFakeRelease(tag: string, repo: string): void {
  if (tag !== RELEASE_TAG || repo !== FAKE_GITHUB_REPO) {
    throw new Error(`fake GitHub has no release ${repo}@${tag}`);
  }
}

interface FakeGitHubRecord {
  readonly attested: string[];
  readonly uploaded: { readonly name: string; readonly bytes: Buffer }[];
  readonly events: string[];
  prompted: boolean;
}

function buildFakeGitHubHooks(fx: PackedReleaseFixture, draftHasInstallScript: boolean, record: FakeGitHubRecord) {
  const draftAssets = [
    RELEASE_MANIFEST_FILENAME,
    RELEASE_CHECKSUMS_FILENAME,
    ...ARCHIVE_FILENAMES,
    ...(draftHasInstallScript ? [INSTALL_SCRIPT_FILENAME] : []),
  ];
  return {
    tokenOverride: "fake-token-for-acceptance-965",
    fetchImpl: buildFakeReleasesFetch(draftAssets),
    downloadAssets: async (tag: string, repo: string, destDir: string) => {
      assertFakeRelease(tag, repo);
      await clonePackedReleaseDir(fx, destDir);
      if (!draftHasInstallScript) await rm(join(destDir, INSTALL_SCRIPT_FILENAME), { force: true });
    },
    verifyAttestation: (filePath: string, repo: string) => {
      if (repo !== FAKE_GITHUB_REPO) throw new Error(`unexpected attestation repo ${repo}`);
      record.attested.push(basename(filePath));
      return Promise.resolve();
    },
    uploadSignature: async (tag: string, repo: string, sigPath: string) => {
      assertFakeRelease(tag, repo);
      const name = basename(sigPath);
      record.uploaded.push({ name, bytes: await readFile(sigPath) });
      record.events.push(`upload:${name}`);
    },
    publishRelease: (tag: string, repo: string) => {
      assertFakeRelease(tag, repo);
      record.events.push(`publish:${tag}`);
      return Promise.resolve();
    },
  };
}

async function signViaFakeGitHub(fx: PackedReleaseFixture, draftHasInstallScript: boolean) {
  const repoRoot = await getTaggedRepoDir(fx.headSha);
  const record: FakeGitHubRecord = { attested: [], uploaded: [], events: [], prompted: false };
  const outcome = await runReleaseSignGitHubTag({
    repoRoot,
    tag: RELEASE_TAG,
    repo: FAKE_GITHUB_REPO,
    mainRef: "refs/heads/main",
    privateKeyPath: fx.privPath,
    publicKeyPath: fx.pubPath,
    localNodeBin: fx.nodeShim,
    stageApp: lightStageApp(),
    env: {},
    promptPassphrase: () => {
      record.prompted = true;
      return Promise.resolve(TEST_PASSPHRASE);
    },
    ...buildFakeGitHubHooks(fx, draftHasInstallScript, record),
  }).then(
    () => ({ ok: true, message: "" }),
    (err: unknown) => ({ ok: false, message: err instanceof Error ? err.message : String(err) }),
  );
  return { outcome, record };
}

describe("#965 第 1 条 / release:sign --tag（假 GitHub、隔离的测试预发布标签）", () => {
  it("草稿 Release 缺 install.sh 时拒绝盖章：报错点名 install.sh，不问密码、不上传、不公开", async () => {
    const { outcome, record } = await signViaFakeGitHub(await getPackedFixture(), false);
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toMatch(/install\.sh/u);
    expect(record.prompted).toBe(false);
    expect(record.events).toEqual([]);
  });

  it("草稿带 install.sh 时：核验它的构建来源，盖章后把 install.sh.sig 与 release-manifest.sig.json 一并上传再公开，两份签名都用测试公钥验得过", async () => {
    const fx = await getPackedFixture();
    const { outcome, record } = await signViaFakeGitHub(fx, true);
    expect(outcome).toEqual({ ok: true, message: "" });
    expect(record.attested).toEqual(expect.arrayContaining([...ARCHIVE_FILENAMES, RELEASE_CHECKSUMS_FILENAME, INSTALL_SCRIPT_FILENAME]));
    expect(record.uploaded.map((u) => u.name).sort()).toEqual([INSTALL_SCRIPT_SIGNATURE_FILENAME, RELEASE_SIGNATURE_FILENAME].sort());
    expect(record.events.at(-1), "全部签名上传完才公开").toBe(`publish:${RELEASE_TAG}`);
    expect(record.events.filter((e) => e.startsWith("publish:"))).toHaveLength(1);

    const [publicKey, manifestText, commitBytes] = await Promise.all([
      readPublicKeyFile(fx.pubPath),
      readFile(fx.packed.manifestPath, "utf8"),
      readCommitBlobBytes(REPO_ROOT, fx.headSha, INSTALL_SCRIPT_REPO_PATH),
    ]);
    const manifestSig = record.uploaded.find((u) => u.name === RELEASE_SIGNATURE_FILENAME);
    const installSig = record.uploaded.find((u) => u.name === INSTALL_SCRIPT_SIGNATURE_FILENAME);
    expect(manifestSignatureVerifies(manifestText, manifestSig?.bytes.toString("utf8") ?? "{}", publicKey)).toBe(true);
    expect(inspectDetachedSignature(commitBytes, installSig?.bytes ?? Buffer.alloc(0), publicKey)).toEqual(STRICT_DETACHED_SIGNATURE);
  });
});

const WorkflowStepSchema = z.object({
  uses: z.string().optional(),
  run: z.string().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
});

const ReleaseWorkflowSchema = z.object({
  jobs: z.object({ publish: z.object({ steps: z.array(WorkflowStepSchema) }) }),
});

async function readPublishSteps(): Promise<readonly z.infer<typeof WorkflowStepSchema>[]> {
  const raw: unknown = parseYaml(await readFile(join(REPO_ROOT, RELEASE_WORKFLOW_PATH), "utf8"));
  return ReleaseWorkflowSchema.parse(raw).jobs.publish.steps;
}

function shellTokens(script: string): readonly string[] {
  return script
    .split(/\s+/u)
    .map((token) => token.replace(/^["']|["']$/gu, ""))
    .filter((token) => token.length > 0 && token !== "\\");
}

describe("#965 第 1 条 / release.yml 的 publish 作业带上 install.sh（静态解析）", () => {
  it("构建来源证明的 subject-path 包含 dist-release/install.sh（以及既有的压缩包与 SHA256SUMS.txt）", async () => {
    const attestSteps = (await readPublishSteps()).filter((s) => s.uses?.startsWith("actions/attest-build-provenance@") === true);
    expect(attestSteps.length).toBeGreaterThanOrEqual(1);
    const subjects = attestSteps.flatMap((s) => {
      const subjectPath = s.with?.["subject-path"];
      return typeof subjectPath === "string" ? shellTokens(subjectPath) : [];
    });
    expect(subjects).toEqual(expect.arrayContaining(["dist-release/install.sh", "dist-release/*.tar.gz", "dist-release/SHA256SUMS.txt"]));
  });

  it("挂进草稿 Release 的资产包含 dist-release/install.sh、dist-release/*.tar.gz、dist-release/SHA256SUMS.txt 与 dist-release/release-manifest.json", async () => {
    const releaseRuns = (await readPublishSteps())
      .map((s) => s.run ?? "")
      .filter((run) => /\bgh\s+release\s+(?:create|upload)\b/u.test(run));
    expect(releaseRuns.join("\n")).toMatch(/\bgh\s+release\s+create\b[\s\S]*--draft\b/u);
    expect(releaseRuns.flatMap(shellTokens)).toEqual(
      expect.arrayContaining([
        "dist-release/install.sh",
        "dist-release/*.tar.gz",
        "dist-release/SHA256SUMS.txt",
        "dist-release/release-manifest.json",
      ]),
    );
  });
});
