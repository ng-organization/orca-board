import { execFile } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { chmod, copyFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  RELEASE_CHECKSUMS_FILENAME,
  RELEASE_MANIFEST_FILENAME,
  RELEASE_SIGNATURE_FILENAME,
  RELEASE_TARGETS,
  ReleaseSignatureFileSchema,
  buildReleaseSigningPayload,
  formatReleaseArchiveFilename,
  parseJson,
} from "@orca-board/contract";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { packageReleaseTargets, readRepoNodeVersion } from "../packaging/bundle.ts";
import { runReleaseSignGitHubTag } from "./sign-github.ts";
import { runReleaseKeygen, runReleaseSignDirectory } from "./sign-ops.ts";

// Acceptance for issue #182, success criterion 1 (both release:sign paths):
// signing must behave the same with or without herdr-core terminal variables,
// and the signature it writes must verify against the public key.

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const FAKE_PASS = "acceptance-pass-182-signing";
const RELEASE_VERSION = "0.1.0";
const RELEASE_TAG = `v${RELEASE_VERSION}`;
const FAKE_GITHUB_REPO = "acceptance-owner/acceptance-repo";

const TERMINAL_VAR_NAMES = [
  "HC_TERMINAL_ID",
  "HC_TERMINAL_SOCKET",
  "HC_SCOPE",
] as const;

type TerminalVarName = (typeof TERMINAL_VAR_NAMES)[number];

const FAKE_TERMINAL_VALUES: Readonly<Record<TerminalVarName, string>> = {
  HC_TERMINAL_ID: "acceptance-terminal-182",
  HC_TERMINAL_SOCKET: "/nonexistent/acceptance-182/hc.sock",
  HC_SCOPE: "acceptance-scope-182",
};

const fakePrompt = (): Promise<string> => Promise.resolve(FAKE_PASS);

const perTestDirs: string[] = [];
const fixtureDirs: string[] = [];

async function makeTempDir(prefix: string, bucket: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  bucket.push(dir);
  return dir;
}

async function removeAll(bucket: string[]): Promise<void> {
  while (bucket.length > 0) {
    const dir = bucket.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

beforeEach(() => {
  // Start every case from "no terminal variable", whatever terminal runs the suite.
  for (const name of TERMINAL_VAR_NAMES) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await removeAll(perTestDirs);
});

afterAll(async () => {
  await removeAll(fixtureDirs);
});

interface SignFixture {
  readonly privPath: string;
  readonly pubPath: string;
  readonly nodeShim: string;
  readonly packedDir: string;
  readonly taggedRepoDir: string;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], { cwd });
  return stdout.trim();
}

async function createExecutableNodeShim(dir: string): Promise<string> {
  const shimPath = join(dir, "node-shim");
  await writeFile(shimPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, {
    encoding: "utf8",
    mode: 0o755,
  });
  await chmod(shimPath, 0o755);
  return shimPath;
}

// A throwaway repo that borrows this checkout's objects, so the release tag and
// "main" ref live only in a temp dir and the real repository is never touched.
async function createTaggedRepoForHead(headSha: string): Promise<string> {
  const repoDir = await makeTempDir("orca-182-tagged-repo-", fixtureDirs);
  const commonDir = await git(REPO_ROOT, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  await git(repoDir, ["init", "-q", "-b", "main"]);
  await writeFile(
    join(repoDir, ".git", "objects", "info", "alternates"),
    `${join(commonDir, "objects")}\n`,
    "utf8",
  );
  await git(repoDir, ["config", "--local", "core.logAllRefUpdates", "false"]);
  await git(repoDir, ["update-ref", "refs/heads/main", headSha]);
  await git(repoDir, ["tag", RELEASE_TAG, headSha]);
  await copyFile(join(REPO_ROOT, "LICENSE"), join(repoDir, "LICENSE"));
  return repoDir;
}

async function buildSignFixture(): Promise<SignFixture> {
  const workDir = await makeTempDir("orca-182-sign-fixture-", fixtureDirs);
  const privPath = join(workDir, "owner-keys", "release-signing.key.pem");
  const pubPath = join(workDir, "release-signing.pub.pem");
  const packedDir = join(workDir, "dist-release");
  await runReleaseKeygen({
    repoRoot: REPO_ROOT,
    privateKeyPath: privPath,
    publicKeyPath: pubPath,
    promptPassphrase: fakePrompt,
  });
  const nodeShim = await createExecutableNodeShim(workDir);
  const headSha = await git(REPO_ROOT, ["rev-parse", "--verify", "HEAD^{commit}"]);
  await packageReleaseTargets({
    repoRoot: REPO_ROOT,
    version: RELEASE_VERSION,
    releaseSeq: 1,
    tag: RELEASE_TAG,
    commitSha: headSha,
    nodeVersion: await readRepoNodeVersion(REPO_ROOT),
    outDir: packedDir,
    publicKeyPath: pubPath,
    localNodeBin: nodeShim,
    skipSmokeTest: true,
  });
  const taggedRepoDir = await createTaggedRepoForHead(headSha);
  return { privPath, pubPath, nodeShim, packedDir, taggedRepoDir };
}

let fixturePromise: Promise<SignFixture> | undefined;

// Built lazily inside the first test that needs it (terminal variables are
// cleared by beforeEach at that point), then reused read-only by every case.
function getSignFixture(): Promise<SignFixture> {
  fixturePromise ??= buildSignFixture();
  return fixturePromise;
}

async function signatureVerifiesWithPublicKey(params: {
  readonly manifestText: string;
  readonly signatureText: string;
  readonly pubPath: string;
}): Promise<boolean> {
  const sig = parseJson(params.signatureText, ReleaseSignatureFileSchema);
  const publicKey = createPublicKey(await readFile(params.pubPath, "utf8"));
  return verify(
    null,
    Buffer.from(buildReleaseSigningPayload(params.manifestText), "utf8"),
    publicKey,
    Buffer.from(sig.signatureBase64, "base64"),
  );
}

function settle(promise: Promise<unknown>): Promise<{ readonly ok: boolean; readonly message: string }> {
  return promise.then(
    () => ({ ok: true, message: "" }),
    (err: unknown) => ({ ok: false, message: String(err) }),
  );
}

async function signViaSignOps(fx: SignFixture) {
  const artifactsDir = await makeTempDir("orca-182-sign-dir-", perTestDirs);
  await cp(fx.packedDir, artifactsDir, { recursive: true });
  const outcome = await settle(
    runReleaseSignDirectory({
      repoRoot: REPO_ROOT,
      artifactsDir,
      privateKeyPath: fx.privPath,
      publicKeyPath: fx.pubPath,
      minPreviousSeq: 0,
      localNodeBin: fx.nodeShim,
      promptPassphrase: fakePrompt,
    }),
  );
  const manifestText = await readFile(join(artifactsDir, RELEASE_MANIFEST_FILENAME), "utf8");
  const signatureText = outcome.ok
    ? await readFile(join(artifactsDir, RELEASE_SIGNATURE_FILENAME), "utf8")
    : "";
  return { outcome, manifestText, signatureText };
}

function fakeGitHubReleasesFetch(): typeof fetch {
  const draftAssets = [
    RELEASE_MANIFEST_FILENAME,
    RELEASE_CHECKSUMS_FILENAME,
    ...RELEASE_TARGETS.map((t) => formatReleaseArchiveFilename(RELEASE_VERSION, t)),
  ].map((name) => ({ name, browser_download_url: `https://example.invalid/assets/${name}` }));
  const body = JSON.stringify([
    { tag_name: RELEASE_TAG, draft: true, prerelease: false, assets: draftAssets },
  ]);
  return (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(`https://api.github.com/repos/${FAKE_GITHUB_REPO}/releases`)) {
      return Promise.resolve(new Response(body, { status: 200 }));
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
}

async function signViaSignGitHub(fx: SignFixture) {
  const uploadedSignatures: string[] = [];
  const publishedTags: string[] = [];
  const outcome = await settle(
    runReleaseSignGitHubTag({
      repoRoot: fx.taggedRepoDir,
      tag: RELEASE_TAG,
      repo: FAKE_GITHUB_REPO,
      mainRef: "refs/heads/main",
      privateKeyPath: fx.privPath,
      publicKeyPath: fx.pubPath,
      localNodeBin: fx.nodeShim,
      promptPassphrase: fakePrompt,
      tokenOverride: "fake-token-for-acceptance",
      fetchImpl: fakeGitHubReleasesFetch(),
      downloadAssets: async (tag, repo, destDir) => {
        if (tag !== RELEASE_TAG || repo !== FAKE_GITHUB_REPO) {
          throw new Error(`fake GitHub has no release ${repo}@${tag}`);
        }
        await cp(fx.packedDir, destDir, { recursive: true });
      },
      verifyAttestation: () => Promise.resolve(),
      uploadSignature: async (tag, repo, sigPath) => {
        if (tag !== RELEASE_TAG || repo !== FAKE_GITHUB_REPO) {
          throw new Error(`fake GitHub has no release ${repo}@${tag}`);
        }
        uploadedSignatures.push(await readFile(sigPath, "utf8"));
      },
      publishRelease: (tag) => {
        publishedTags.push(tag);
        return Promise.resolve();
      },
    }),
  );
  const manifestText = await readFile(join(fx.packedDir, RELEASE_MANIFEST_FILENAME), "utf8");
  return { outcome, manifestText, uploadedSignatures, publishedTags };
}

describe("#182 criterion 1 / sign-ops release:sign (--dir)", () => {
  it("baseline without terminal variables: signs, and the signature file verifies with the public key", async () => {
    const fx = await getSignFixture();
    const { outcome, manifestText, signatureText } = await signViaSignOps(fx);
    expect(outcome).toEqual({ ok: true, message: "" });
    expect(
      await signatureVerifiesWithPublicKey({ manifestText, signatureText, pubPath: fx.pubPath }),
    ).toBe(true);
  });

  it.each(TERMINAL_VAR_NAMES)(
    "with only %s set: still signs (no AI-terminal refusal), and the signature file verifies with the public key",
    async (name) => {
      const fx = await getSignFixture();
      vi.stubEnv(name, FAKE_TERMINAL_VALUES[name]);
      const { outcome, manifestText, signatureText } = await signViaSignOps(fx);
      expect(outcome.message).not.toContain("拒绝在 AI 终端里执行");
      expect(outcome).toEqual({ ok: true, message: "" });
      expect(
        await signatureVerifiesWithPublicKey({ manifestText, signatureText, pubPath: fx.pubPath }),
      ).toBe(true);
    },
  );
});

describe("#182 criterion 1 / sign-github release:sign (--tag, fake GitHub)", () => {
  it("baseline without terminal variables: signs, uploads a signature that verifies with the public key, and publishes", async () => {
    const fx = await getSignFixture();
    const { outcome, manifestText, uploadedSignatures, publishedTags } = await signViaSignGitHub(fx);
    expect(outcome).toEqual({ ok: true, message: "" });
    expect(uploadedSignatures).toHaveLength(1);
    expect(
      await signatureVerifiesWithPublicKey({
        manifestText,
        signatureText: uploadedSignatures[0] ?? "",
        pubPath: fx.pubPath,
      }),
    ).toBe(true);
    expect(publishedTags).toEqual([RELEASE_TAG]);
  });

  it.each(TERMINAL_VAR_NAMES)(
    "with only %s set: still signs (no AI-terminal refusal), uploads a signature that verifies with the public key, and publishes",
    async (name) => {
      const fx = await getSignFixture();
      vi.stubEnv(name, FAKE_TERMINAL_VALUES[name]);
      const { outcome, manifestText, uploadedSignatures, publishedTags } = await signViaSignGitHub(fx);
      expect(outcome.message).not.toContain("拒绝在 AI 终端里执行");
      expect(outcome).toEqual({ ok: true, message: "" });
      expect(uploadedSignatures).toHaveLength(1);
      expect(
        await signatureVerifiesWithPublicKey({
          manifestText,
          signatureText: uploadedSignatures[0] ?? "",
          pubPath: fx.pubPath,
        }),
      ).toBe(true);
      expect(publishedTags).toEqual([RELEASE_TAG]);
    },
  );
});
