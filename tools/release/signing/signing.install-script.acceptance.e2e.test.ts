// #965 验收预写（第 1 条，打包与 release:sign --dir 部分）：发版产物带上 install.sh 与它的 Ed25519 独立签名。
// 约定（照此实现）：
// - packageReleaseTargets 把目标提交里的 tools/release/install/install.sh 原样放进输出目录，文件名 install.sh；
//   SHA256SUMS.txt 与 release-manifest.json 的既有契约不变。
// - runReleaseSignDirectory 盖章前核对产物目录里的 install.sh 与目标提交逐字节一致；缺失或不一致直接报错（报错点名 install.sh），
//   不问私钥密码、不写任何签名文件。核对通过后，除 release-manifest.sig.json 外另写 install.sh.sig：对 install.sh 原始字节的
//   Ed25519 签名（node:crypto 的 verify(null, installShBytes, publicKey, sigBytes) 可直接验），文件内容是 64 字节原始签名，
//   或这 64 字节的 base64 文本（可带一个结尾换行）。
// 钥匙全是临时生成的测试钥匙（公钥写在临时目录，不碰仓库正式公钥路径）。release:sign --tag 与 release.yml 部分见
// signing.install-script-github.acceptance.e2e.test.ts。
// 考的是 install.sh 的字节、签名、上传和公开顺序，跟应用目录里装了什么无关，所以打包和盖章前核对共用一份轻量应用目录（#1167）；
// 真构建加盖章前核对由 packaging.e2e.test.ts 守着。
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  RELEASE_CHECKSUMS_FILENAME,
  RELEASE_MANIFEST_FILENAME,
  RELEASE_SIGNATURE_FILENAME,
  RELEASE_TARGETS,
  formatReleaseArchiveFilename,
} from "@orca-board/contract";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { clonePackedReleaseDir, type PackedReleaseFixture } from "../packaging/release-fixture.e2e-helper.ts";
import {
  INSTALL_SCRIPT_FILENAME,
  INSTALL_SCRIPT_REPO_PATH,
  INSTALL_SCRIPT_SIGNATURE_FILENAME,
  STRICT_DETACHED_SIGNATURE,
  createPackedFixtureLoader,
  flipOneByte,
  inspectDetachedSignature,
  makeTempDir,
  manifestSignatureVerifies,
  readCommitBlobBytes,
  readPublicKeyFile,
  removeAll,
} from "./install-script-signature.e2e-helper.ts";
import { lightStageApp } from "./light-release.integration-helper.ts";
import { runReleaseSignDirectory, type RunSignResult } from "./sign-ops.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const TEST_PASSPHRASE = "acceptance-965-install-script-pass";
const RELEASE_VERSION = "0.0.1";
const ARCHIVE_FILENAMES = RELEASE_TARGETS.map((t) => formatReleaseArchiveFilename(RELEASE_VERSION, t));

const perTestDirs: string[] = [];
const fixtureDirs: string[] = [];
const packedFixture = createPackedFixtureLoader({ repoRoot: REPO_ROOT, passphrase: TEST_PASSPHRASE, version: RELEASE_VERSION, bucket: fixtureDirs });
const getPackedFixture = packedFixture.get;

afterEach(async () => {
  await removeAll(perTestDirs);
});

afterAll(async () => {
  packedFixture.reset();
  await removeAll(fixtureDirs);
});

async function clonePackedDir(fx: PackedReleaseFixture, prefix: string): Promise<string> {
  return clonePackedReleaseDir(fx, join(await makeTempDir(prefix, perTestDirs), "dist-release"));
}

function signDirectory(fx: PackedReleaseFixture, artifactsDir: string, onPrompt: () => void = () => undefined): Promise<RunSignResult> {
  return runReleaseSignDirectory({
    repoRoot: REPO_ROOT,
    artifactsDir,
    privateKeyPath: fx.privPath,
    publicKeyPath: fx.pubPath,
    minPreviousSeq: 0,
    localNodeBin: fx.nodeShim,
    stageApp: lightStageApp(),
    env: {},
    promptPassphrase: () => {
      onPrompt();
      return Promise.resolve(TEST_PASSPHRASE);
    },
  });
}

interface RejectCase {
  readonly name: string;
  readonly prefix: string;
  readonly mutate: (artifactsDir: string, commitBytes: Buffer) => Promise<void>;
}

const REJECT_CASES: readonly RejectCase[] = [
  {
    name: "产物目录里的 install.sh 被改了 1 个字节时",
    prefix: "orca-965-sign-tamper-",
    mutate: (dir, commitBytes) => writeFile(join(dir, INSTALL_SCRIPT_FILENAME), flipOneByte(commitBytes, Math.floor(commitBytes.length / 2))),
  },
  {
    name: "产物目录里缺 install.sh 时",
    prefix: "orca-965-sign-missing-",
    mutate: (dir) => rm(join(dir, INSTALL_SCRIPT_FILENAME), { force: true }),
  },
];

describe("#965 第 1 条 / 打包与盖章带上 install.sh（release:package、release:sign --dir）", () => {
  it("打包输出目录里有 install.sh，且与目标提交里的 tools/release/install/install.sh 逐字节一致", async () => {
    const fx = await getPackedFixture();
    const outNames = await readdir(fx.packedDir);
    expect(outNames).toEqual(expect.arrayContaining([...ARCHIVE_FILENAMES, RELEASE_CHECKSUMS_FILENAME, RELEASE_MANIFEST_FILENAME]));
    expect(outNames).toContain(INSTALL_SCRIPT_FILENAME);
    const [packedBytes, commitBytes] = await Promise.all([
      readFile(join(fx.packedDir, INSTALL_SCRIPT_FILENAME)),
      readCommitBlobBytes(REPO_ROOT, fx.headSha, INSTALL_SCRIPT_REPO_PATH),
    ]);
    expect(packedBytes.equals(commitBytes), "打包出的 install.sh 必须与目标提交逐字节一致").toBe(true);
  });

  it("盖章同时产出 release-manifest.sig.json 与 install.sh.sig；install.sh.sig 用测试公钥验签通过，签名或脚本改坏 1 个字节都验不过", async () => {
    const fx = await getPackedFixture();
    const artifactsDir = await clonePackedDir(fx, "orca-965-sign-ok-");
    await signDirectory(fx, artifactsDir);
    expect(await readdir(artifactsDir)).toEqual(expect.arrayContaining([RELEASE_SIGNATURE_FILENAME, INSTALL_SCRIPT_SIGNATURE_FILENAME]));

    const [publicKey, manifestText, manifestSigText, installBytes, installSigBytes, commitBytes] = await Promise.all([
      readPublicKeyFile(fx.pubPath),
      readFile(join(artifactsDir, RELEASE_MANIFEST_FILENAME), "utf8"),
      readFile(join(artifactsDir, RELEASE_SIGNATURE_FILENAME), "utf8"),
      readFile(join(artifactsDir, INSTALL_SCRIPT_FILENAME)),
      readFile(join(artifactsDir, INSTALL_SCRIPT_SIGNATURE_FILENAME)),
      readCommitBlobBytes(REPO_ROOT, fx.headSha, INSTALL_SCRIPT_REPO_PATH),
    ]);
    expect(manifestSignatureVerifies(manifestText, manifestSigText, publicKey)).toBe(true);
    expect(installBytes.equals(commitBytes)).toBe(true);
    expect(inspectDetachedSignature(commitBytes, installSigBytes, publicKey)).toEqual(STRICT_DETACHED_SIGNATURE);
  });

  it.each(REJECT_CASES)("$name，盖章前核对直接拒绝：报错点名 install.sh，不问密码，不签出任何签名", async (item) => {
    const fx = await getPackedFixture();
    const artifactsDir = await clonePackedDir(fx, item.prefix);
    await item.mutate(artifactsDir, await readCommitBlobBytes(REPO_ROOT, fx.headSha, INSTALL_SCRIPT_REPO_PATH));

    let prompted = false;
    await expect(signDirectory(fx, artifactsDir, () => { prompted = true; })).rejects.toThrow(/install\.sh/u);
    expect(prompted, "核对没过就不该问私钥密码").toBe(false);
    const outNames = await readdir(artifactsDir);
    expect(outNames).not.toContain(INSTALL_SCRIPT_SIGNATURE_FILENAME);
    expect(outNames).not.toContain(RELEASE_SIGNATURE_FILENAME);
  });
});
