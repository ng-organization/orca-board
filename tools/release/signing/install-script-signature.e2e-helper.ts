// #965 验收共用：install.sh 独立签名的读取与严格验签、按提交逐字节取文件、借用本仓库对象的一次性打标签仓库。
// 只给 signing.install-script*.acceptance.e2e.test.ts 用；钥匙全是测试临时生成的，不碰仓库正式公钥路径。
import { execFile } from "node:child_process";
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ReleaseSignatureFileSchema, buildReleaseSigningPayload, parseJson } from "@orca-board/contract";
import { buildPackedReleaseFixture, type PackedReleaseFixture } from "../packaging/release-fixture.e2e-helper.ts";

const execFileAsync = promisify(execFile);

export const INSTALL_SCRIPT_REPO_PATH = "tools/release/install/install.sh";
export const INSTALL_SCRIPT_FILENAME = "install.sh";
export const INSTALL_SCRIPT_SIGNATURE_FILENAME = "install.sh.sig";

const RAW_ED25519_SIGNATURE_BYTES = 64;
const BASE64_ED25519_SIGNATURE_RE = /^[A-Za-z0-9+/]{86}==$/u;

export async function makeTempDir(prefix: string, bucket: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  bucket.push(dir);
  return dir;
}

export async function removeAll(bucket: string[]): Promise<void> {
  for (const dir of bucket.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
}

// 同一测试文件里只真打包一次（全部 4 个目标，跳过冒烟），用到时才打；reset 后下次再用会重打。
export function createPackedFixtureLoader(params: {
  readonly repoRoot: string;
  readonly passphrase: string;
  readonly version: string;
  readonly bucket: string[];
}): { readonly get: () => Promise<PackedReleaseFixture>; readonly reset: () => void } {
  let packedPromise: Promise<PackedReleaseFixture> | undefined;
  return {
    get: () => {
      packedPromise ??= buildPackedReleaseFixture({
        repoRoot: params.repoRoot,
        passphrase: params.passphrase,
        tempDirs: params.bucket,
        version: params.version,
        releaseSeq: 1,
        skipSmokeTest: true,
      });
      return packedPromise;
    },
    reset: () => {
      packedPromise = undefined;
    },
  };
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], { cwd });
  return stdout.trim();
}

export async function readCommitBlobBytes(repoRoot: string, commitSha: string, repoRelPath: string): Promise<Buffer> {
  const { stdout } = await execFileAsync("git", ["show", `${commitSha}:${repoRelPath}`], {
    cwd: repoRoot,
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

// 发版标签与 main 只存在于临时目录：一次性仓库经 alternates 借用本仓库对象，真实仓库一个引用都不动。
export async function createTaggedRepoForHead(params: {
  readonly repoRoot: string;
  readonly headSha: string;
  readonly tag: string;
  readonly bucket: string[];
}): Promise<string> {
  const repoDir = await makeTempDir("orca-965-tagged-repo-", params.bucket);
  const commonDir = await git(params.repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  await git(repoDir, ["init", "-q", "-b", "main"]);
  await writeFile(join(repoDir, ".git", "objects", "info", "alternates"), `${join(commonDir, "objects")}\n`, "utf8");
  await git(repoDir, ["config", "--local", "core.logAllRefUpdates", "false"]);
  await git(repoDir, ["update-ref", "refs/heads/main", params.headSha]);
  await git(repoDir, ["tag", params.tag, params.headSha]);
  await copyFile(join(params.repoRoot, "LICENSE"), join(repoDir, "LICENSE"));
  return repoDir;
}

export async function readPublicKeyFile(publicKeyPath: string): Promise<KeyObject> {
  return createPublicKey(await readFile(publicKeyPath, "utf8"));
}

// install.sh.sig 的约定：64 字节原始 Ed25519 签名，或这 64 字节的 base64 文本（可带一个结尾换行）。
function decodeDetachedSignature(fileBytes: Buffer): Buffer | null {
  if (fileBytes.length === RAW_ED25519_SIGNATURE_BYTES) return fileBytes;
  const text = fileBytes.toString("latin1").replace(/\r?\n$/u, "");
  return BASE64_ED25519_SIGNATURE_RE.test(text) ? Buffer.from(text, "base64") : null;
}

function detachedSignatureVerifies(content: Buffer, signatureFileBytes: Buffer, publicKey: KeyObject): boolean {
  const signature = decodeDetachedSignature(signatureFileBytes);
  return signature !== null && verify(null, content, publicKey, signature);
}

export function flipOneByte(bytes: Buffer, index: number): Buffer {
  const copy = Buffer.from(bytes);
  copy[index] = (copy[index] ?? 0) ^ 0x01;
  return copy;
}

export interface DetachedSignatureReport {
  readonly verifies: boolean;
  readonly rawSignatureLength: number | null;
  readonly corruptedSignatureVerifies: readonly boolean[];
  readonly corruptedSignatureFileVerifies: boolean;
  readonly corruptedContentVerifies: readonly boolean[];
}

export const STRICT_DETACHED_SIGNATURE: DetachedSignatureReport = {
  verifies: true,
  rawSignatureLength: RAW_ED25519_SIGNATURE_BYTES,
  corruptedSignatureVerifies: [false, false, false],
  corruptedSignatureFileVerifies: false,
  corruptedContentVerifies: [false, false, false],
};

// 原生 Ed25519 验签 verify(null, installShBytes, publicKey, sigBytes)，并把签名首/中/尾字节、签名文件中间 1 字节、
// install.sh 首/中/尾字节分别改坏后再验，全都必须验不过。
export function inspectDetachedSignature(content: Buffer, signatureFileBytes: Buffer, publicKey: KeyObject): DetachedSignatureReport {
  const rawSignature = decodeDetachedSignature(signatureFileBytes);
  const edges = (length: number): readonly number[] => [0, Math.floor(length / 2), length - 1];
  return {
    verifies: detachedSignatureVerifies(content, signatureFileBytes, publicKey),
    rawSignatureLength: rawSignature?.length ?? null,
    corruptedSignatureVerifies:
      rawSignature === null ? [] : edges(rawSignature.length).map((i) => verify(null, content, publicKey, flipOneByte(rawSignature, i))),
    corruptedSignatureFileVerifies: detachedSignatureVerifies(
      content,
      flipOneByte(signatureFileBytes, Math.floor(signatureFileBytes.length / 2)),
      publicKey,
    ),
    corruptedContentVerifies: edges(content.length).map((i) => detachedSignatureVerifies(flipOneByte(content, i), signatureFileBytes, publicKey)),
  };
}

export function manifestSignatureVerifies(manifestText: string, signatureText: string, publicKey: KeyObject): boolean {
  const sig = parseJson(signatureText, ReleaseSignatureFileSchema);
  return verify(
    null,
    Buffer.from(buildReleaseSigningPayload(manifestText), "utf8"),
    publicKey,
    Buffer.from(sig.signatureBase64, "base64"),
  );
}
