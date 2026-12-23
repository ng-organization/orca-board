import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  RELEASE_CHECKSUMS_FILENAME,
  RELEASE_MANIFEST_FILENAME,
  RELEASE_PUBLIC_KEY_REPO_PATH,
  RELEASE_SIGNATURE_FILENAME,
  ReleaseManifestSchema,
  formatReleaseChecksums,
  parseJson,
  serializeReleaseManifest,
  type ReleaseArtifactEntry,
  type ReleaseManifest,
  type ReleaseSignatureFile,
} from "@orca-board/contract";
import {
  computeFileSha256AndSize,
  resolveAccountConfigDir,
} from "@orca-board/host-runtime";
import {
  RELEASE_INSTALL_SCRIPT_SIGNATURE_FILENAME,
  pathLstatOrNull,
  verifyInstallScriptAgainstCommit,
} from "../packaging/install-script.ts";
import type { exportCleanCommitAndStageApp } from "../packaging/staging.ts";
import {
  assertEncryptedPrivateKeyPem,
  assertPrivateKeyFileModeSafe,
  assertPrivateKeyOutsideRepo,
  generateEncryptedEd25519KeyPair,
  readAndValidatePinnedPublicKey,
  signCanonicalManifestWithEncryptedKey,
  signDetachedBytesWithEncryptedKey,
  validatePassphraseStrength,
} from "./crypto.ts";
import { promptHiddenPassphrase, type PassphrasePromptFn } from "./tty-prompt.ts";
import { verifyArtifactsMatchCleanCommitBuild } from "./verify-tree.ts";

function resolveDefaultPrivateKeyPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return join(
    resolveAccountConfigDir({ env }),
    "release-keys",
    "release-signing.key.pem",
  );
}

export interface RunKeygenOptions {
  readonly repoRoot: string;
  readonly privateKeyPath?: string;
  readonly publicKeyPath?: string;
  readonly force?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly promptPassphrase?: PassphrasePromptFn;
}

export interface RunKeygenResult {
  readonly privateKeyPath: string;
  readonly publicKeyPath: string;
  readonly fingerprintHex: string;
}

export async function runReleaseKeygen(
  options: RunKeygenOptions,
): Promise<RunKeygenResult> {
  const env = options.env ?? process.env;
  const privateKeyPath = resolve(
    options.privateKeyPath ?? resolveDefaultPrivateKeyPath(env),
  );
  const publicKeyPath = resolve(
    options.publicKeyPath ?? join(options.repoRoot, RELEASE_PUBLIC_KEY_REPO_PATH),
  );
  await assertPrivateKeyOutsideRepo(privateKeyPath, options.repoRoot);
  const existing = await pathLstatOrNull(privateKeyPath);
  if (existing !== null && existing.isSymbolicLink()) {
    throw new Error(`发版私钥路径不得是符号链接：${privateKeyPath}`);
  }
  if (options.force !== true && existing !== null) {
    throw new Error(
      `发版私钥文件已存在：${privateKeyPath}。为防止覆盖现有钥匙导致已经装了的人无法验签，默认拒绝覆盖；确需轮换新钥匙请显式传 --force 并先备份旧钥匙。`,
    );
  }
  const prompt = options.promptPassphrase ?? promptHiddenPassphrase;
  const pass1 = await prompt("请输入新的发版私钥密码（至少 12 位，不回显）：");
  validatePassphraseStrength(pass1);
  const pass2 = await prompt("请再次输入密码确认：");
  if (pass1 !== pass2) {
    throw new Error("两次输入的密码不一致，已取消生成钥匙。");
  }
  const generated = generateEncryptedEd25519KeyPair(pass1);
  const keyDir = dirname(privateKeyPath);
  await mkdir(keyDir, { recursive: true, mode: 0o700 });
  await chmod(keyDir, 0o700);
  await writeFile(privateKeyPath, generated.encryptedPrivateKeyPem, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(privateKeyPath, 0o600);
  await mkdir(dirname(publicKeyPath), { recursive: true });
  await writeFile(publicKeyPath, generated.publicKeyPem, "utf8");
  return {
    privateKeyPath,
    publicKeyPath,
    fingerprintHex: generated.fingerprintHex,
  };
}

async function verifyArchiveChecksumAndSize(
  artifactsDir: string,
  artifact: ReleaseArtifactEntry,
): Promise<void> {
  const archivePath = join(artifactsDir, artifact.filename);
  const actual = await computeFileSha256AndSize(archivePath);
  if (actual.sizeBytes !== artifact.sizeBytes) {
    throw new Error(
      `${artifact.filename} 大小不一致（清单=${String(artifact.sizeBytes)} 实际=${String(actual.sizeBytes)}）。`,
    );
  }
  if (actual.sha256 !== artifact.sha256) {
    throw new Error(
      `${artifact.filename} SHA-256 不一致（清单=${artifact.sha256} 实际=${actual.sha256}）。`,
    );
  }
}

async function verifyLocalChecksumsAgainstManifest(
  artifactsDir: string,
  manifest: ReleaseManifest,
): Promise<void> {
  const checksumsPath = join(artifactsDir, RELEASE_CHECKSUMS_FILENAME);
  const rawChecksums = await readFile(checksumsPath, "utf8");
  if (rawChecksums !== formatReleaseChecksums(manifest)) {
    throw new Error(
      `${RELEASE_CHECKSUMS_FILENAME} 与 ${RELEASE_MANIFEST_FILENAME} 不一致，已拒绝盖章。`,
    );
  }
  for (const artifact of manifest.artifacts) {
    await verifyArchiveChecksumAndSize(artifactsDir, artifact);
  }
}

export interface RunSignDirOptions {
  readonly repoRoot: string;
  readonly artifactsDir: string;
  readonly privateKeyPath?: string;
  readonly publicKeyPath?: string;
  readonly minPreviousSeq?: number;
  readonly signedAt?: string;
  readonly localNodeBin?: string;
  readonly cacheDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly promptPassphrase?: PassphrasePromptFn;
  /** 只给代码调用用：换掉盖章前核对用的参照应用目录怎么来；照样逐文件核对。不传就从干净提交重新构建。 */
  readonly stageApp?: typeof exportCleanCommitAndStageApp;
}

export interface RunSignResult {
  readonly manifest: ReleaseManifest;
  readonly signature: ReleaseSignatureFile;
  readonly manifestPath: string;
  readonly signaturePath: string;
  readonly installScriptSignaturePath: string;
  readonly fingerprintHex: string;
}

async function loadSigningKeysAndManifest(options: RunSignDirOptions) {
  const env = options.env ?? process.env;
  const pinnedPub = await readAndValidatePinnedPublicKey(
    options.repoRoot,
    options.publicKeyPath,
  );
  const privateKeyPath = resolve(
    options.privateKeyPath ?? resolveDefaultPrivateKeyPath(env),
  );
  await assertPrivateKeyOutsideRepo(privateKeyPath, options.repoRoot);
  await assertPrivateKeyFileModeSafe(privateKeyPath);
  const encryptedPrivateKeyPem = await readFile(privateKeyPath, "utf8");
  assertEncryptedPrivateKeyPem(encryptedPrivateKeyPem);

  const manifestPath = join(options.artifactsDir, RELEASE_MANIFEST_FILENAME);
  const rawManifestText = await readFile(manifestPath, "utf8");
  const manifest = parseJson(rawManifestText, ReleaseManifestSchema);
  if (rawManifestText !== serializeReleaseManifest(manifest)) {
    throw new Error(
      `${RELEASE_MANIFEST_FILENAME} 不是规范序列化格式，已拒绝盖章。`,
    );
  }
  return { pinnedPub, encryptedPrivateKeyPem, manifestPath, rawManifestText, manifest };
}

async function writeReleaseSignatureFiles(params: {
  readonly artifactsDir: string;
  readonly manifestText: string;
  readonly installScriptBytes: Buffer;
  readonly encryptedPrivateKeyPem: string;
  readonly passphrase: string;
  readonly expectedPublicKeyPem: string;
  readonly signedAt?: string;
}): Promise<{
  readonly signature: ReleaseSignatureFile;
  readonly signaturePath: string;
  readonly installScriptSignaturePath: string;
}> {
  const signed = signCanonicalManifestWithEncryptedKey({
    manifestText: params.manifestText,
    encryptedPrivateKeyPem: params.encryptedPrivateKeyPem,
    passphrase: params.passphrase,
    expectedPublicKeyPem: params.expectedPublicKeyPem,
    ...(params.signedAt !== undefined ? { signedAt: params.signedAt } : {}),
  });
  const installScriptSigBytes = signDetachedBytesWithEncryptedKey({
    content: params.installScriptBytes,
    encryptedPrivateKeyPem: params.encryptedPrivateKeyPem,
    passphrase: params.passphrase,
    expectedPublicKeyPem: params.expectedPublicKeyPem,
  });
  const signaturePath = join(params.artifactsDir, RELEASE_SIGNATURE_FILENAME);
  const installScriptSignaturePath = join(
    params.artifactsDir,
    RELEASE_INSTALL_SCRIPT_SIGNATURE_FILENAME,
  );
  await writeFile(signaturePath, signed.signatureText, "utf8");
  await writeFile(installScriptSignaturePath, installScriptSigBytes);
  return { signature: signed.signature, signaturePath, installScriptSignaturePath };
}

export async function runReleaseSignDirectory(
  options: RunSignDirOptions,
): Promise<RunSignResult> {
  const { pinnedPub, encryptedPrivateKeyPem, manifestPath, rawManifestText, manifest } =
    await loadSigningKeysAndManifest(options);
  if (
    options.minPreviousSeq !== undefined &&
    manifest.releaseSeq <= options.minPreviousSeq
  ) {
    throw new Error(
      `发版序号 ${String(manifest.releaseSeq)} 必须严格大于已发布的最高序号 ${String(options.minPreviousSeq)}。`,
    );
  }
  await verifyLocalChecksumsAgainstManifest(options.artifactsDir, manifest);
  const installScriptBytes = await verifyInstallScriptAgainstCommit(
    options.repoRoot,
    options.artifactsDir,
    manifest.commitSha,
  );
  await verifyArtifactsMatchCleanCommitBuild({
    repoRoot: options.repoRoot,
    artifactsDir: options.artifactsDir,
    manifest,
    pinnedPublicKey: pinnedPub,
    hasExplicitPublicKeyOverride: options.publicKeyPath !== undefined,
    ...(options.localNodeBin !== undefined
      ? { localNodeBin: options.localNodeBin }
      : {}),
    ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
    ...(options.stageApp !== undefined ? { stageApp: options.stageApp } : {}),
  });

  const prompt = options.promptPassphrase ?? promptHiddenPassphrase;
  const passphrase = await prompt(
    `请输入发版私钥密码以对 ${manifest.tag}（序号 ${String(manifest.releaseSeq)}）盖章（不回显）：`,
  );
  const written = await writeReleaseSignatureFiles({
    artifactsDir: options.artifactsDir,
    manifestText: rawManifestText,
    installScriptBytes,
    encryptedPrivateKeyPem,
    passphrase,
    expectedPublicKeyPem: pinnedPub.pem,
    ...(options.signedAt !== undefined ? { signedAt: options.signedAt } : {}),
  });
  return {
    manifest,
    signature: written.signature,
    manifestPath,
    signaturePath: written.signaturePath,
    installScriptSignaturePath: written.installScriptSignaturePath,
    fingerprintHex: pinnedPub.fingerprintHex,
  };
}
