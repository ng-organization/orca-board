// #1088 验收，标准 3：盖章前的干净构建核对有一个只给代码用的替换入口，用不用它都不松。
// 约定（照此实现）：runReleaseSignDirectory 和 runReleaseSignGitHubTag 的选项各加一个可选的 `stageApp`，
// 类型和 packageReleaseTargets 的 `stageApp` 相同（{ repoRoot, commitSha, stagingAppDir, publicKeyPath } → Promise<void>），
// 由它往 stagingAppDir 写参照应用目录；--tag 那条路原样转给 --dir 那条路。不传就照旧从干净提交重新构建。
// 产物用轻量应用目录打（light-release.integration-helper.ts）；PATH 最前面放会记账、一调就失败的假 pnpm，
// 所以「走了真的整仓构建」看得见，又不会真跑起来。GitHub 全部假注入，标签只建在一次性仓库里。
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  RELEASE_CHECKSUMS_FILENAME,
  RELEASE_MANIFEST_FILENAME,
  RELEASE_SIGNATURE_FILENAME,
  RELEASE_TARGETS,
  formatReleaseArchiveFilename,
} from "@orca-board/contract";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clonePackedReleaseDir, type PackedReleaseFixture } from "../packaging/release-fixture.e2e-helper.ts";
import {
  INSTALL_SCRIPT_FILENAME,
  INSTALL_SCRIPT_SIGNATURE_FILENAME,
  createTaggedRepoForHead,
  manifestSignatureVerifies,
  readPublicKeyFile,
  removeAll,
} from "./install-script-signature.e2e-helper.ts";
import {
  LIGHT_APP_FILE,
  LIGHT_APP_HTML,
  LOOKALIKE_STAGE_APP_ENV,
  installRecordingPnpm,
  lightStageApp,
  packLightRelease,
  type RecordingPnpm,
  type StageApp,
} from "./light-release.integration-helper.ts";
import { runReleaseSignGitHubTag } from "./sign-github.ts";
import { runReleaseSignDirectory } from "./sign-ops.ts";

// 入口还没加时也能过类型检查；加上之后这两个类型和原选项类型一样。
type SignDirOptions = Parameters<typeof runReleaseSignDirectory>[0] & { readonly stageApp?: StageApp };
type SignTagOptions = Parameters<typeof runReleaseSignGitHubTag>[0] & { readonly stageApp?: StageApp };

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PASSPHRASE = "acceptance-1088-stage-app-pass";
const VERSION = "0.1.0";
const TAG = `v${VERSION}`;
const GITHUB_REPO = "acceptance-owner/acceptance-1088-repo";
const SIGNATURE_FILES = [INSTALL_SCRIPT_SIGNATURE_FILENAME, RELEASE_SIGNATURE_FILENAME].sort();

const fixtureDirs: string[] = [];
const perTestDirs: string[] = [];
let releasePromise: Promise<PackedReleaseFixture> | undefined;
let taggedRepoPromise: Promise<string> | undefined;
let pnpm: RecordingPnpm;

function getRelease(): Promise<PackedReleaseFixture> {
  releasePromise ??= packLightRelease({ repoRoot: REPO_ROOT, passphrase: PASSPHRASE, version: VERSION, bucket: fixtureDirs });
  return releasePromise;
}

function getTaggedRepo(headSha: string): Promise<string> {
  taggedRepoPromise ??= createTaggedRepoForHead({ repoRoot: REPO_ROOT, headSha, tag: TAG, bucket: fixtureDirs });
  return taggedRepoPromise;
}

async function makePerTestDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orca-1088-stage-app-"));
  perTestDirs.push(dir);
  return dir;
}

beforeEach(async () => {
  pnpm = await installRecordingPnpm(await makePerTestDir());
  vi.stubEnv("PATH", pnpm.path);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await removeAll(perTestDirs);
});

afterAll(async () => {
  await removeAll(fixtureDirs);
});

interface SignAttempt {
  readonly error: string | null;
  readonly prompted: boolean;
  /** --dir：写进产物目录的签名文件；--tag：上传到假 GitHub 的签名文件。 */
  readonly signatures: ReadonlyMap<string, string>;
  readonly published: readonly string[];
}

interface AttemptParams {
  readonly stageApp?: StageApp;
  readonly env?: Readonly<Record<string, string>>;
}

function errorText(promise: Promise<unknown>): Promise<string | null> {
  return promise.then(() => null, (err: unknown) => (err instanceof Error ? err.message : String(err)));
}

async function signDirectory(params: AttemptParams): Promise<SignAttempt> {
  const fx = await getRelease();
  const artifactsDir = await clonePackedReleaseDir(fx, join(await makePerTestDir(), "dist-release"));
  let prompted = false;
  const options: SignDirOptions = {
    repoRoot: REPO_ROOT,
    artifactsDir,
    privateKeyPath: fx.privPath,
    publicKeyPath: fx.pubPath,
    localNodeBin: fx.nodeShim,
    env: params.env ?? {},
    promptPassphrase: () => {
      prompted = true;
      return Promise.resolve(PASSPHRASE);
    },
    ...(params.stageApp !== undefined ? { stageApp: params.stageApp } : {}),
  };
  const error = await errorText(runReleaseSignDirectory(options));
  const signatures = new Map<string, string>();
  for (const name of (await readdir(artifactsDir)).filter((n) => n.includes(".sig"))) {
    signatures.set(name, await readFile(join(artifactsDir, name), "utf8"));
  }
  return { error, prompted, signatures, published: [] };
}

function fakeReleasesFetch(): typeof fetch {
  const names = [
    RELEASE_MANIFEST_FILENAME,
    RELEASE_CHECKSUMS_FILENAME,
    INSTALL_SCRIPT_FILENAME,
    ...RELEASE_TARGETS.map((target) => formatReleaseArchiveFilename(VERSION, target)),
  ];
  const assets = names.map((name) => ({ name, browser_download_url: `https://example.invalid/${name}` }));
  return () => Promise.resolve(Response.json([{ tag_name: TAG, draft: true, prerelease: false, assets }]));
}

function assertFakeRelease(tag: string, repo: string): void {
  if (tag !== TAG || repo !== GITHUB_REPO) throw new Error(`假 GitHub 上没有 ${repo}@${tag}`);
}

async function signGitHubTag(params: AttemptParams): Promise<SignAttempt> {
  const fx = await getRelease();
  let prompted = false;
  const signatures = new Map<string, string>();
  const published: string[] = [];
  const options: SignTagOptions = {
    repoRoot: await getTaggedRepo(fx.headSha),
    tag: TAG,
    repo: GITHUB_REPO,
    mainRef: "refs/heads/main",
    privateKeyPath: fx.privPath,
    publicKeyPath: fx.pubPath,
    localNodeBin: fx.nodeShim,
    env: params.env ?? {},
    promptPassphrase: () => {
      prompted = true;
      return Promise.resolve(PASSPHRASE);
    },
    tokenOverride: "fake-token-for-acceptance-1088",
    fetchImpl: fakeReleasesFetch(),
    downloadAssets: async (tag, repo, destDir) => {
      assertFakeRelease(tag, repo);
      await clonePackedReleaseDir(fx, destDir);
    },
    verifyAttestation: () => Promise.resolve(),
    uploadSignature: async (tag, repo, sigPath) => {
      assertFakeRelease(tag, repo);
      signatures.set(basename(sigPath), await readFile(sigPath, "utf8"));
    },
    publishRelease: (tag, repo) => {
      assertFakeRelease(tag, repo);
      published.push(tag);
      return Promise.resolve();
    },
    ...(params.stageApp !== undefined ? { stageApp: params.stageApp } : {}),
  };
  const error = await errorText(runReleaseSignGitHubTag(options));
  return { error, prompted, signatures, published };
}

const SIGN_PATHS = [
  { path: "--dir", sign: signDirectory, publishedWhenSigned: [] },
  { path: "--tag", sign: signGitHubTag, publishedWhenSigned: [TAG] },
] as const;

function expectNothingSigned(attempt: SignAttempt): void {
  expect({ prompted: attempt.prompted, signatures: [...attempt.signatures.keys()], published: attempt.published }).toEqual({
    prompted: false,
    signatures: [],
    published: [],
  });
}

describe.each(SIGN_PATHS)("#1088 标准 3 / release:sign $path", ({ sign, publishedWhenSigned }) => {
  it("传了 stageApp：拿清单里的提交调它一次、不做整仓构建，产物与参照目录一致就盖章，签名用公钥验得过", async () => {
    const fx = await getRelease();
    const stagedCommits: string[] = [];
    const attempt = await sign({
      stageApp: async (request) => {
        stagedCommits.push(request.commitSha);
        await lightStageApp()(request);
      },
    });
    expect({ error: attempt.error, stagedCommits, pnpmCalls: await pnpm.calls() }).toEqual({
      error: null,
      stagedCommits: [fx.headSha],
      pnpmCalls: [],
    });
    expect([...attempt.signatures.keys()].sort()).toEqual(SIGNATURE_FILES);
    expect(attempt.published).toEqual(publishedWhenSigned);
    const [manifestText, publicKey] = await Promise.all([
      readFile(fx.packed.manifestPath, "utf8"),
      readPublicKeyFile(fx.pubPath),
    ]);
    expect(manifestSignatureVerifies(manifestText, attempt.signatures.get(RELEASE_SIGNATURE_FILENAME) ?? "{}", publicKey)).toBe(true);
  });

  it("传了 stageApp，但产物跟参照目录差一个字节：拒绝盖章并点名那个文件，不问密码、不写签名", async () => {
    const oneByteOff = LIGHT_APP_HTML.replace("light", "lighu");
    expect(Buffer.byteLength(oneByteOff)).toBe(Buffer.byteLength(LIGHT_APP_HTML));
    const attempt = await sign({ stageApp: lightStageApp(oneByteOff) });
    expect(attempt.error ?? "没有报错，已经盖章").toContain(`条目不一致 app/${LIGHT_APP_FILE}`);
    expectNothingSigned(attempt);
  });

  it("传了 stageApp，但参照目录比产物多一个文件：拒绝盖章并点名那个文件，不问密码、不写签名", async () => {
    const attempt = await sign({
      stageApp: async (request) => {
        await lightStageApp()(request);
        await writeFile(join(request.stagingAppDir, "extra.js"), "", "utf8");
      },
    });
    expect(attempt.error ?? "没有报错，已经盖章").toContain("缺少条目 app/extra.js");
    expectNothingSigned(attempt);
  });

  it("没传 stageApp，环境变量里再怎么写也照旧从干净提交做整仓构建；构建不成就拒绝盖章，不问密码、不写签名", async () => {
    for (const [name, value] of Object.entries(LOOKALIKE_STAGE_APP_ENV)) vi.stubEnv(name, value);
    const attempt = await sign({ env: LOOKALIKE_STAGE_APP_ENV });
    expect(await pnpm.calls()).toContainEqual(expect.stringMatching(/^install --prod --frozen-lockfile /u));
    expect(attempt.error ?? "没有报错，已经盖章").toContain("pnpm install");
    expectNothingSigned(attempt);
  });
});
