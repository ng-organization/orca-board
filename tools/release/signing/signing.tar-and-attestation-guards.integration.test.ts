import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import {
  RELEASE_CHECKSUMS_FILENAME,
  RELEASE_MANIFEST_FILENAME,
  RELEASE_METADATA_FILENAME,
  RELEASE_TARGETS,
  formatReleaseArchiveFilename,
  formatReleaseChecksums,
  serializeReleaseManifest,
  type ReleaseManifest,
} from "@orca-board/contract";
import {
  encodeTarArchiveBuffer,
  type TarWriteBufferEntry,
} from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { runReleaseSignGitHubTag } from "./sign-github.ts";
import { runReleaseKeygen, runReleaseSignDirectory } from "./sign-ops.ts";
import {
  INSTALL_SCRIPT_REPO_PATH,
  RELEASE_INSTALL_SCRIPT_FILENAME,
} from "../packaging/install-script.ts";
import { readGitFileBytesAtCommit } from "../packaging/git-ops.ts";
import { prepareStagedReleaseApp } from "../packaging/staging.ts";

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

async function createTarGzWithDuplicateMetadata(params: {
  readonly archivePath: string;
  readonly version: string;
  readonly commitSha: string;
  readonly target: (typeof RELEASE_TARGETS)[number];
  readonly firstSeq: number;
  readonly secondSeq: number;
  readonly includeBackdoor: boolean;
}): Promise<void> {
  const firstMeta = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      version: params.version,
      releaseSeq: params.firstSeq,
      tag: `v${params.version}`,
      commitSha: params.commitSha,
      target: params.target,
      nodeVersion: "26.13.1",
      builtAt: "2026-12-07T09:00:00.000Z",
    }),
    "utf8",
  );
  const secondMeta = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      version: params.version,
      releaseSeq: params.secondSeq,
      tag: `v${params.version}`,
      commitSha: params.commitSha,
      target: params.target,
      nodeVersion: "26.13.1",
      builtAt: "2026-12-07T09:00:00.000Z",
    }),
    "utf8",
  );
  const entries: TarWriteBufferEntry[] = [
    { path: `./${RELEASE_METADATA_FILENAME}`, kind: "file", content: firstMeta },
  ];
  if (params.includeBackdoor) {
    entries.push({ path: "app/BACKDOOR.js", kind: "file", content: Buffer.from("evil();\n", "utf8") });
  }
  entries.push({ path: RELEASE_METADATA_FILENAME, kind: "file", content: secondMeta });
  const tarBytes = encodeTarArchiveBuffer(entries);
  await writeFile(params.archivePath, gzipSync(tarBytes));
}

it("Audit2 #1: staged release app must omit build-host pnpm metadata (.modules.yaml & .pnpm-workspace-state-v1.json)", async () => {
  const dir = await makeTempDir("orca-audit2-repro-");
  const privPath = join(dir, "keys", "release-signing.key.pem");
  const pubPath = join(dir, "release-signing.pub.pem");
  await runReleaseKeygen({
    repoRoot: REPO_ROOT,
    privateKeyPath: privPath,
    publicKeyPath: pubPath,
    env: {},
    promptPassphrase: () => Promise.resolve("repro-passphrase-2026"),
  });
  const stagingAppDir = join(dir, "app");
  await prepareStagedReleaseApp({
    repoRoot: REPO_ROOT,
    stagingAppDir,
    publicKeyPath: pubPath,
  });

  await expect(stat(join(stagingAppDir, "node_modules", ".modules.yaml"))).rejects.toThrow();
  await expect(
    stat(join(stagingAppDir, "node_modules", ".pnpm-workspace-state-v1.json")),
  ).rejects.toThrow();
});

async function buildDuplicateArchiveFixture(dir: string, pass: string) {
  const privPath = join(dir, "keys", "release-signing.key.pem");
  const pubPath = join(dir, "release-signing.pub.pem");
  const artifactsDir = join(dir, "dist");
  await mkdir(artifactsDir, { recursive: true });
  await runReleaseKeygen({
    repoRoot: REPO_ROOT,
    privateKeyPath: privPath,
    publicKeyPath: pubPath,
    env: {},
    promptPassphrase: () => Promise.resolve(pass),
  });
  const { stdout: headOut } = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
  });
  const commitSha = headOut.trim();
  const artifacts = [];
  for (const target of RELEASE_TARGETS) {
    const filename = formatReleaseArchiveFilename("0.5.0", target);
    const archivePath = join(artifactsDir, filename);
    await createTarGzWithDuplicateMetadata({
      archivePath,
      version: "0.5.0",
      commitSha,
      target,
      firstSeq: 5,
      secondSeq: 1,
      includeBackdoor: true,
    });
    const bytes = await readFile(archivePath);
    artifacts.push({
      target,
      filename,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.length,
      nodeVersion: "26.13.1",
    });
  }
  const manifest: ReleaseManifest = {
    schemaVersion: 1,
    version: "0.5.0",
    releaseSeq: 5,
    tag: "v0.5.0",
    commitSha,
    publishedAt: "2026-12-07T09:00:00.000Z",
    nodeVersion: "26.13.1",
    artifacts,
  };
  await writeFile(join(artifactsDir, RELEASE_MANIFEST_FILENAME), serializeReleaseManifest(manifest), "utf8");
  await writeFile(join(artifactsDir, RELEASE_CHECKSUMS_FILENAME), formatReleaseChecksums(manifest), "utf8");
  const commitInstallBytes = await readGitFileBytesAtCommit(REPO_ROOT, commitSha, INSTALL_SCRIPT_REPO_PATH);
  if (commitInstallBytes === null) {
    throw new Error(`Missing ${INSTALL_SCRIPT_REPO_PATH} at ${commitSha}`);
  }
  await writeFile(join(artifactsDir, RELEASE_INSTALL_SCRIPT_FILENAME), commitInstallBytes, { mode: 0o755 });
  return { privPath, pubPath, artifactsDir };
}

it("Audit2 #2: release:sign refuses duplicate tar entries and backdoor files BEFORE prompting passphrase", async () => {
  const dir = await makeTempDir("orca-audit2-dup-");
  const pass = "owner-passphrase-2026";
  const { privPath, pubPath, artifactsDir } = await buildDuplicateArchiveFixture(dir, pass);

  let prompted = false;
  await expect(
    runReleaseSignDirectory({
      repoRoot: REPO_ROOT,
      artifactsDir,
      privateKeyPath: privPath,
      publicKeyPath: pubPath,
      minPreviousSeq: 4,
      env: {},
      promptPassphrase: () => {
        prompted = true;
        return Promise.resolve(pass);
      },
    }),
  ).rejects.toThrow("TAR_DUPLICATE_ENTRY");
  expect(prompted).toBe(false);
});

async function initMinimalTaggedRepo(pass: string) {
  const repoDir = await makeTempDir("orca-attest-git-");
  const keyBase = await makeTempDir("orca-attest-keys-");
  const privPath = join(keyBase, "release-signing.key.pem");
  const pubPath = join(repoDir, "apps", "cli", "src", "release", "release-signing.pub.pem");
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  await runReleaseKeygen({
    repoRoot: repoDir,
    privateKeyPath: privPath,
    publicKeyPath: pubPath,
    env: {},
    promptPassphrase: () => Promise.resolve(pass),
  });
  await writeFile(join(repoDir, ".node-version"), "26.13.1\n", "utf8");
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir, env: gitEnv });
  await execFileAsync("git", ["add", "."], { cwd: repoDir, env: gitEnv });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir, env: gitEnv });
  await execFileAsync("git", ["tag", "v0.1.0"], { cwd: repoDir, env: gitEnv });
  return { repoDir, privPath, pubPath };
}

it("Audit2 #3: runReleaseSignGitHubTag verifies GitHub attestations before prompting passphrase", async () => {
  const pass = "attest-passphrase-2026";
  const { repoDir, privPath, pubPath } = await initMinimalTaggedRepo(pass);
  const fullAssets = [
    RELEASE_MANIFEST_FILENAME,
    RELEASE_CHECKSUMS_FILENAME,
    RELEASE_INSTALL_SCRIPT_FILENAME,
    ...RELEASE_TARGETS.map((t) => formatReleaseArchiveFilename("0.1.0", t)),
  ].map((name) => ({ name, browser_download_url: `https://example.test/${name}` }));

  const attestedFiles: string[] = [];
  let prompted = false;
  await expect(
    runReleaseSignGitHubTag({
      repoRoot: repoDir,
      tag: "v0.1.0",
      mainRef: "refs/heads/main",
      privateKeyPath: privPath,
      publicKeyPath: pubPath,
      env: {},
      tokenOverride: "test-token",
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify([{ tag_name: "v0.1.0", draft: true, prerelease: false, assets: fullAssets }]),
            { status: 200 },
          ),
        ),
      downloadAssets: () => Promise.resolve(),
      verifyAttestation: (filePath) => {
        attestedFiles.push(filePath);
        return Promise.reject(new Error("attestation_failed_sentinel"));
      },
      promptPassphrase: () => {
        prompted = true;
        return Promise.resolve(pass);
      },
    }),
  ).rejects.toThrow("attestation_failed_sentinel");
  expect(attestedFiles).toHaveLength(1);
  expect(prompted).toBe(false);
});
