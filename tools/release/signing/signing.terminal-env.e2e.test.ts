import { execFile } from "node:child_process";
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RELEASE_INSTALL_SCRIPT_FILENAME,
  RELEASE_INSTALL_SCRIPT_SIGNATURE_FILENAME,
} from "../packaging/install-script.ts";
import { clonePackedReleaseDir, type PackedReleaseFixture } from "../packaging/release-fixture.e2e-helper.ts";
import { lightStageApp, packLightRelease } from "./light-release.integration-helper.ts";
import { runReleaseSignGitHubTag } from "./sign-github.ts";
import { runReleaseSignDirectory } from "./sign-ops.ts";

// Acceptance for issue #182, success criterion 1 (both release:sign paths):
// signing must behave the same with or without herdr-core terminal variables,
// and the signature it writes must verify against the public key.
// Terminal variables have no bearing on what the app tree contains, so packing and the
// pre-signing check share one light app tree (#1088). The real clean build plus signing is
// covered by packaging.e2e.test.ts and signing.install-script*.acceptance.e2e.test.ts.

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const FAKE_PASS = "acceptance-pass-182-signing";
const RELEASE_VERSION = "0.1.0";
const RELEASE_TAG = `v${RELEASE_VERSION}`;
const FAKE_GITHUB_REPO = "acceptance-owner/acceptance-repo";
const FAKE_GITHUB_RELEASES_URL_PREFIX = `https://api.github.com/repos/${FAKE_GITHUB_REPO}/releases`;
const FAKE_GITHUB_RELEASES_BODY = JSON.stringify([
  {
    tag_name: RELEASE_TAG,
    draft: true,
    prerelease: false,
    assets: [
      RELEASE_MANIFEST_FILENAME,
      RELEASE_CHECKSUMS_FILENAME,
      RELEASE_INSTALL_SCRIPT_FILENAME,
      ...RELEASE_TARGETS.map((t) => formatReleaseArchiveFilename(RELEASE_VERSION, t)),
    ].map((name) => ({ name, browser_download_url: `https://example.invalid/assets/${name}` })),
  },
]);

const TERMINAL_VAR_NAMES = ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE"] as const;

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

interface PreparedSignFixture {
  readonly packed: PackedReleaseFixture;
  readonly publicKey: KeyObject;
  readonly packedManifestText: string;
}

let preparedFixture: PreparedSignFixture | undefined;
let taggedRepoPromise: Promise<string> | undefined;

beforeAll(async () => {
  const packed = await packLightRelease({
    repoRoot: REPO_ROOT,
    passphrase: FAKE_PASS,
    version: RELEASE_VERSION,
    bucket: fixtureDirs,
  });
  const [pubPem, packedManifestText] = await Promise.all([
    readFile(packed.pubPath, "utf8"),
    readFile(packed.packed.manifestPath, "utf8"),
  ]);
  preparedFixture = { packed, publicKey: createPublicKey(pubPem), packedManifestText };
});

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
  preparedFixture = undefined;
  taggedRepoPromise = undefined;
  await removeAll(fixtureDirs);
});

function requirePreparedFixture(): PreparedSignFixture {
  if (preparedFixture === undefined) {
    throw new Error("Sign fixture was not initialized by beforeAll.");
  }
  return preparedFixture;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], { cwd });
  return stdout.trim();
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

function getTaggedRepoDir(headSha: string): Promise<string> {
  taggedRepoPromise ??= createTaggedRepoForHead(headSha);
  return taggedRepoPromise;
}

function signatureVerifiesWithPublicKey(params: {
  readonly manifestText: string;
  readonly signatureText: string;
  readonly publicKey: KeyObject;
}): boolean {
  const sig = parseJson(params.signatureText, ReleaseSignatureFileSchema);
  return verify(
    null,
    Buffer.from(buildReleaseSigningPayload(params.manifestText), "utf8"),
    params.publicKey,
    Buffer.from(sig.signatureBase64, "base64"),
  );
}

function settle(promise: Promise<unknown>): Promise<{ readonly ok: boolean; readonly message: string }> {
  return promise.then(
    () => ({ ok: true, message: "" }),
    (err: unknown) => ({ ok: false, message: String(err) }),
  );
}

async function signViaSignOps(fx: PackedReleaseFixture) {
  const artifactsDir = await makeTempDir("orca-182-sign-dir-", perTestDirs);
  await clonePackedReleaseDir(fx, artifactsDir);
  const outcome = await settle(
    runReleaseSignDirectory({
      repoRoot: REPO_ROOT,
      artifactsDir,
      privateKeyPath: fx.privPath,
      publicKeyPath: fx.pubPath,
      minPreviousSeq: 0,
      localNodeBin: fx.nodeShim,
      stageApp: lightStageApp(),
      promptPassphrase: fakePrompt,
    }),
  );
  const manifestText = await readFile(join(artifactsDir, RELEASE_MANIFEST_FILENAME), "utf8");
  const signatureText = outcome.ok
    ? await readFile(join(artifactsDir, RELEASE_SIGNATURE_FILENAME), "utf8")
    : "";
  return { outcome, manifestText, signatureText };
}

const fakeGitHubReleasesFetch: typeof fetch = (input) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith(FAKE_GITHUB_RELEASES_URL_PREFIX)) {
    return Promise.resolve(new Response(FAKE_GITHUB_RELEASES_BODY, { status: 200 }));
  }
  return Promise.resolve(new Response("not found", { status: 404 }));
};

async function signViaSignGitHub(fx: PreparedSignFixture) {
  const taggedRepoDir = await getTaggedRepoDir(fx.packed.headSha);
  const uploadedFiles = new Map<string, Buffer>();
  const publishedTags: string[] = [];
  const outcome = await settle(
    runReleaseSignGitHubTag({
      repoRoot: taggedRepoDir,
      tag: RELEASE_TAG,
      repo: FAKE_GITHUB_REPO,
      mainRef: "refs/heads/main",
      privateKeyPath: fx.packed.privPath,
      publicKeyPath: fx.packed.pubPath,
      localNodeBin: fx.packed.nodeShim,
      stageApp: lightStageApp(),
      promptPassphrase: fakePrompt,
      tokenOverride: "fake-token-for-acceptance",
      fetchImpl: fakeGitHubReleasesFetch,
      downloadAssets: async (tag, repo, destDir) => {
        if (tag !== RELEASE_TAG || repo !== FAKE_GITHUB_REPO) {
          throw new Error(`fake GitHub has no release ${repo}@${tag}`);
        }
        await clonePackedReleaseDir(fx.packed, destDir);
      },
      verifyAttestation: () => Promise.resolve(),
      uploadSignature: async (tag, repo, sigPath) => {
        if (tag !== RELEASE_TAG || repo !== FAKE_GITHUB_REPO) {
          throw new Error(`fake GitHub has no release ${repo}@${tag}`);
        }
        uploadedFiles.set(basename(sigPath), await readFile(sigPath));
      },
      publishRelease: (tag) => {
        publishedTags.push(tag);
        return Promise.resolve();
      },
    }),
  );
  return { outcome, manifestText: fx.packedManifestText, uploadedFiles, publishedTags };
}

describe("#182 criterion 1 / sign-ops release:sign (--dir)", () => {
  it("baseline without terminal variables: signs, and the signature file verifies with the public key", async () => {
    const fx = requirePreparedFixture();
    const { outcome, manifestText, signatureText } = await signViaSignOps(fx.packed);
    expect(outcome).toEqual({ ok: true, message: "" });
    expect(signatureVerifiesWithPublicKey({ manifestText, signatureText, publicKey: fx.publicKey })).toBe(true);
  });

  it.each(TERMINAL_VAR_NAMES)(
    "with only %s set: still signs (no AI-terminal refusal), and the signature file verifies with the public key",
    async (name) => {
      const fx = requirePreparedFixture();
      vi.stubEnv(name, FAKE_TERMINAL_VALUES[name]);
      const { outcome, manifestText, signatureText } = await signViaSignOps(fx.packed);
      expect(outcome.message).not.toContain("拒绝在 AI 终端里执行");
      expect(outcome).toEqual({ ok: true, message: "" });
      expect(signatureVerifiesWithPublicKey({ manifestText, signatureText, publicKey: fx.publicKey })).toBe(true);
    },
  );
});

describe("#182 criterion 1 / sign-github release:sign (--tag, fake GitHub)", () => {
  it("baseline without terminal variables: signs, uploads a signature that verifies with the public key, and publishes", async () => {
    const fx = requirePreparedFixture();
    const { outcome, manifestText, uploadedFiles, publishedTags } = await signViaSignGitHub(fx);
    expect(outcome).toEqual({ ok: true, message: "" });
    expect([...uploadedFiles.keys()].sort()).toEqual(
      [RELEASE_INSTALL_SCRIPT_SIGNATURE_FILENAME, RELEASE_SIGNATURE_FILENAME].sort(),
    );
    expect(
      signatureVerifiesWithPublicKey({
        manifestText,
        signatureText: uploadedFiles.get(RELEASE_SIGNATURE_FILENAME)?.toString("utf8") ?? "",
        publicKey: fx.publicKey,
      }),
    ).toBe(true);
    expect(publishedTags).toEqual([RELEASE_TAG]);
  });

  it.each(TERMINAL_VAR_NAMES)(
    "with only %s set: still signs (no AI-terminal refusal), uploads a signature that verifies with the public key, and publishes",
    async (name) => {
      const fx = requirePreparedFixture();
      vi.stubEnv(name, FAKE_TERMINAL_VALUES[name]);
      const { outcome, manifestText, uploadedFiles, publishedTags } = await signViaSignGitHub(fx);
      expect(outcome.message).not.toContain("拒绝在 AI 终端里执行");
      expect(outcome).toEqual({ ok: true, message: "" });
      expect([...uploadedFiles.keys()].sort()).toEqual(
        [RELEASE_INSTALL_SCRIPT_SIGNATURE_FILENAME, RELEASE_SIGNATURE_FILENAME].sort(),
      );
      expect(
        signatureVerifiesWithPublicKey({
          manifestText,
          signatureText: uploadedFiles.get(RELEASE_SIGNATURE_FILENAME)?.toString("utf8") ?? "",
          publicKey: fx.publicKey,
        }),
      ).toBe(true);
      expect(publishedTags).toEqual([RELEASE_TAG]);
    },
  );
});
