import { execFile } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  InstalledReleaseMetadataSchema,
  RELEASE_CHECKSUMS_FILENAME,
  RELEASE_MANIFEST_FILENAME,
  RELEASE_SIGNATURE_FILENAME,
  RELEASE_TARGETS,
  ReleaseManifestSchema,
  buildReleaseSigningPayload,
  formatReleaseArchiveFilename,
  serializeReleaseManifest,
  serializeReleaseSignatureFile,
  type ReleaseManifest,
} from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { runDetachedNode } from "../../testing/fixtures/detached-node.integration-helper.ts";
import { RELEASE_INSTALL_SCRIPT_FILENAME } from "../packaging/install-script.ts";
import { runReleasePreflight } from "../release-preflight.ts";
import { assertPrivateKeyOutsideRepo } from "./crypto.ts";
import { findHighestPublishedReleaseSeq } from "./github-release.ts";
import { runReleaseSignGitHubTag } from "./sign-github.ts";
import { runReleaseKeygen } from "./sign-ops.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeManifest(releaseSeq: number, version = "0.1.0"): ReleaseManifest {
  return {
    schemaVersion: 1,
    version,
    releaseSeq,
    tag: `v${version}`,
    commitSha: "a".repeat(40),
    publishedAt: "2026-12-07T08:00:00.000Z",
    nodeVersion: "26.13.1",
    artifacts: RELEASE_TARGETS.map((target, idx) => ({
      target,
      filename: formatReleaseArchiveFilename(version, target),
      sha256: String(idx + 1).repeat(64),
      sizeBytes: 2048 + idx,
      nodeVersion: "26.13.1",
    })),
  };
}

interface Ed25519Pair {
  readonly publicKey: KeyObject;
  readonly privateKey: KeyObject;
}

function signManifest(manifest: ReleaseManifest, kp: Ed25519Pair) {
  const manifestText = serializeReleaseManifest(manifest);
  const manifestSha256 = createHash("sha256").update(manifestText, "utf8").digest("hex");
  const fp = createHash("sha256").update(kp.publicKey.export({ type: "spki", format: "der" })).digest("hex");
  const sigText = serializeReleaseSignatureFile({
    schemaVersion: 1,
    algorithm: "ed25519",
    keyFingerprint: fp,
    manifestSha256,
    signatureBase64: sign(null, Buffer.from(buildReleaseSigningPayload(manifestText), "utf8"), kp.privateKey).toString("base64"),
    signedAt: "2026-12-07T08:05:00.000Z",
  });
  return { manifestText, sigText };
}

async function initTaggedRepoWithKey(version = "0.1.0") {
  const repoDir = await makeTempDir("orca-audit-git-");
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (args: readonly string[]) => execFileAsync("git", [...args], { cwd: repoDir, env: gitEnv });
  await git(["init", "-b", "main"]);
  const kp1 = generateKeyPairSync("ed25519");
  const pubDir = join(repoDir, "apps", "cli", "src", "release");
  await mkdir(pubDir, { recursive: true });
  await writeFile(join(repoDir, ".node-version"), "26.13.1\n", "utf8");
  await writeFile(join(pubDir, "release-signing.pub.pem"), kp1.publicKey.export({ type: "spki", format: "pem" }), "utf8");
  await git(["add", "."]);
  await git(["commit", "-m", "initial tagged commit"]);
  const tagCommit = (await git(["rev-parse", "HEAD"])).stdout.trim();
  await git(["tag", `v${version}`, tagCommit]);
  return { repoDir, git, kp1, pubDir, tagCommit };
}

function buildPaginatedReleasesFetch(kp: Ed25519Pair): typeof fetch {
  const signedPage2 = signManifest(makeManifest(7, "0.7.0"), kp);
  const page1Drafts: {
    readonly tag_name: string;
    readonly draft: boolean;
    readonly prerelease: boolean;
    readonly assets: readonly [];
  }[] = [];
  for (let i = 1; i <= 100; i += 1) {
    page1Drafts.push({
      tag_name: `v0.0.${String(i)}`,
      draft: true,
      prerelease: false,
      assets: [],
    });
  }
  const assets = new Map([
    ["https://example.test/m7.json", signedPage2.manifestText],
    ["https://example.test/m7.sig.json", signedPage2.sigText],
  ]);
  return (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("page=2")) {
      return Promise.resolve(
        new Response(
          JSON.stringify([
            {
              tag_name: "v0.7.0",
              draft: false,
              prerelease: false,
              assets: [
                { name: RELEASE_MANIFEST_FILENAME, browser_download_url: "https://example.test/m7.json" },
                { name: RELEASE_SIGNATURE_FILENAME, browser_download_url: "https://example.test/m7.sig.json" },
              ],
            },
          ]),
          { status: 200 },
        ),
      );
    }
    if (url.includes("/releases?")) {
      return Promise.resolve(
        new Response(JSON.stringify(page1Drafts), {
          status: 200,
          headers: {
            link: '<https://api.github.com/repos/ng-technology-llc/orca-board/releases?per_page=100&page=2>; rel="next"',
          },
        }),
      );
    }
    const body = assets.get(url);
    return Promise.resolve(
      body !== undefined ? new Response(body, { status: 200 }) : new Response("404", { status: 404 }),
    );
  };
}

it("Audit #1: metadata requires releaseSeq, manifest caps seq, and remote lookup paginates & rejects unsigned releases", async () => {
  expect(
    InstalledReleaseMetadataSchema.safeParse({
      schemaVersion: 1,
      version: "0.1.0",
      tag: "v0.1.0",
      commitSha: "a".repeat(40),
      target: "linux-x64",
      nodeVersion: "26.13.1",
      builtAt: "2026-12-07T08:00:00.000Z",
    }).success,
  ).toBe(false);
  expect(
    ReleaseManifestSchema.safeParse(makeManifest(Number.MAX_SAFE_INTEGER)).success,
  ).toBe(false);

  const kp = generateKeyPairSync("ed25519");
  expect(
    await findHighestPublishedReleaseSeq({
      repo: "ng-technology-llc/orca-board",
      fetchImpl: buildPaginatedReleasesFetch(kp),
    }),
  ).toBe(7);

  const missingAssetFetch: typeof fetch = () =>
    Promise.resolve(
      new Response(
        JSON.stringify([{ tag_name: "v0.1.0", draft: false, prerelease: false, assets: [] }]),
        { status: 200 },
      ),
    );
  await expect(
    findHighestPublishedReleaseSeq({
      repo: "ng-technology-llc/orca-board",
      fetchImpl: missingAssetFetch,
    }),
  ).rejects.toThrow("缺少");
});

it("Audit #2: runReleaseSignGitHubTag rejects already-published or already-signed releases before downloading", async () => {
  const { repoDir } = await initTaggedRepoWithKey("0.1.0");
  const fullAssets = [
    RELEASE_MANIFEST_FILENAME,
    RELEASE_CHECKSUMS_FILENAME,
    RELEASE_INSTALL_SCRIPT_FILENAME,
    ...RELEASE_TARGETS.map((t) => formatReleaseArchiveFilename("0.1.0", t)),
  ].map((name) => ({ name, browser_download_url: `https://example.test/${name}` }));
  const base = { repoRoot: repoDir, tag: "v0.1.0", mainRef: "refs/heads/main", env: {}, tokenOverride: "test-token" };
  const makeResp = (body: unknown): typeof fetch => () =>
    Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

  await expect(
    runReleaseSignGitHubTag({
      ...base,
      fetchImpl: makeResp([{ tag_name: "v0.1.0", draft: false, prerelease: false, assets: fullAssets }]),
    }),
  ).rejects.toThrow("draft: false");

  await expect(
    runReleaseSignGitHubTag({
      ...base,
      fetchImpl: makeResp([
        {
          tag_name: "v0.1.0",
          draft: true,
          prerelease: false,
          assets: [...fullAssets, { name: RELEASE_SIGNATURE_FILENAME, browser_download_url: "https://example.test/sig.json" }],
        },
      ]),
    }),
  ).rejects.toThrow(RELEASE_SIGNATURE_FILENAME);
});

it("Audit #3: preflight reads public key and .node-version from target tag commit, not HEAD", async () => {
  const { repoDir, git, kp1, pubDir } = await initTaggedRepoWithKey("0.1.0");
  const kp2 = generateKeyPairSync("ed25519");
  await writeFile(join(repoDir, ".node-version"), "26.14.0\n", "utf8");
  await writeFile(
    join(pubDir, "release-signing.pub.pem"),
    kp2.publicKey.export({ type: "spki", format: "pem" }),
    "utf8",
  );
  await git(["add", "."]);
  await git(["commit", "-m", "later main commit with rotated key and node bump"]);

  const kp1Fp = createHash("sha256")
    .update(kp1.publicKey.export({ type: "spki", format: "der" }))
    .digest("hex");
  const res = await runReleasePreflight({
    repoRoot: repoDir,
    tag: "v0.1.0",
    dryRun: false,
    verifyMain: true,
    mainRef: "refs/heads/main",
    skipRemoteSeqLookup: true,
  });
  expect(res.nodeVersion).toBe("26.13.1");
  expect(res.publicKeyFingerprint).toBe(kp1Fp);
});

it("Audit #4 & #5: tty-prompt catches ENXIO cleanly, and dangling symlinks are refused", async () => {
  const script = `import { promptHiddenPassphrase } from ${JSON.stringify(join(REPO_ROOT, "tools/release/signing/tty-prompt.ts"))};
try {
  await promptHiddenPassphrase("pass: ");
  process.exit(2);
} catch (err) {
  const causeCode = err instanceof Error && err.cause instanceof Error && "code" in err.cause ? String(err.cause.code) : "";
  process.stdout.write("CAUGHT:" + (err instanceof Error ? err.message : String(err)) + "\\nCAUSE:" + causeCode + "\\n");
  setImmediate(() => process.exit(0));
}`;
  const { code, stdout, stderr } = await runDetachedNode({
    args: ["--input-type=module", "-e", script],
  });
  expect(code).toBe(0);
  expect(stderr).toBe("");
  expect(stdout).toContain("CAUGHT:无法打开交互式控制终端（/dev/tty）");
  expect(stdout).toContain("CAUSE:ENXIO");

  const repoDir = await makeTempDir("orca-audit5-repo-");
  const outsideDir = await makeTempDir("orca-audit5-outside-");
  const danglingLink = join(outsideDir, "sneaky.key.pem");
  await symlink(join(repoDir, "leaked.key.pem"), danglingLink);
  await expect(assertPrivateKeyOutsideRepo(danglingLink, repoDir)).rejects.toThrow("符号链接");
  await expect(
    runReleaseKeygen({
      repoRoot: repoDir,
      privateKeyPath: danglingLink,
      publicKeyPath: join(repoDir, "pub.pem"),
      env: {},
      promptPassphrase: () => Promise.resolve("strong-passphrase-2026"),
    }),
  ).rejects.toThrow("符号链接");
});
