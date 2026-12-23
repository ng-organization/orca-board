// #925 验收预写共用桩（离线发行包）：真签名的 Ed25519 测试钥匙、手写 ustar 归档（可造 ../、绝对路径、越界软链、硬链接、管道、重复路径等
// 恶意条目）、按发版口径写出的目录式发行源（包 + release-manifest.json + release-manifest.sig.json + SHA256SUMS.txt），以及黑盒调用
// tools/release/release-package.ts 的入口。只用 Node 标准库与 @orca-board/contract、@orca-board/host-runtime 公开入口，测试钥匙每次现生成，绝不碰真实发版钥匙。
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
  RELEASE_CHECKSUMS_FILENAME, RELEASE_MANIFEST_FILENAME, RELEASE_PUBLIC_KEY_REPO_PATH, RELEASE_SIGNATURE_FILENAME, RELEASE_TARGETS,
  buildReleaseSigningPayload, formatReleaseArchiveFilename, formatReleaseChecksums, resolveReleaseTarget, serializeReleaseManifest,
  serializeReleaseSignatureFile, type ReleaseManifest, type ReleaseTarget,
} from "@orca-board/contract";
import { DEFAULTS_TOML_REPO_PATH } from "@orca-board/host-runtime";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
export const INSTALL_SH = join(REPO_ROOT, "tools", "release", "install", "install.sh");
const RELEASE_PACKAGE_TS = join(REPO_ROOT, "tools", "release", "release-package.ts");
export const HOST_TARGET: ReleaseTarget = resolveReleaseTarget(process.platform, process.arch) ?? "linux-x64";
export const NODE_VERSION = readFileSync(join(REPO_ROOT, ".node-version"), "utf8").trim();
// 不手写仓库内路径（#188 验收第 3 条）：编排三张表与默认配置同目录，一律由 host-runtime 导出的常量推出。
const ORCH_TABLE_REL = join(dirname(DEFAULTS_TOML_REPO_PATH), "orchestration-tables.toml");

export interface KeyPair { readonly publicKey: KeyObject; readonly privateKey: KeyObject }
export const newKeyPair = (): KeyPair => generateKeyPairSync("ed25519");
export const pemOf = (key: KeyPair): string => key.publicKey.export({ type: "spki", format: "pem" });
/** 与 release:fingerprint 同口径：SPKI DER 的 SHA-256 小写十六进制。 */
export const fingerprintOf = (key: KeyPair): string => createHash("sha256").update(key.publicKey.export({ type: "spki", format: "der" })).digest("hex");

type TarKind = "file" | "dir" | "symlink" | "hardlink" | "fifo";
export interface RawTarEntry { readonly path: string; readonly kind: TarKind; readonly content?: string; readonly mode?: number; readonly linkTarget?: string }
const TYPE_FLAG: Readonly<Record<TarKind, string>> = { file: "0", hardlink: "1", symlink: "2", dir: "5", fifo: "6" };

function putText(block: Buffer, offset: number, width: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > width) throw new Error(`tar field overflow: ${text}`);
  bytes.copy(block, offset);
}
const putOctal = (block: Buffer, offset: number, width: number, value: number): void => { putText(block, offset, width, `${value.toString(8).padStart(width - 1, "0")}\0`); };

/** 与正式包同款的规范 ustar 头（mtime 0、uid/gid 0），但不做任何路径校验：故意能写出 ../、绝对路径与越界链接，供「解包前扫条目」用例造恶意包。 */
function rawHeader(entry: RawTarEntry, size: number): Buffer {
  const block = Buffer.alloc(512);
  let [prefix, name] = ["", entry.path];
  if (Buffer.byteLength(name) > 100) {
    const cut = entry.path.lastIndexOf("/", entry.path.length - 2);
    [prefix, name] = [entry.path.slice(0, cut), entry.path.slice(cut + 1)];
  }
  putText(block, 0, 100, name);
  putOctal(block, 100, 8, entry.mode ?? (entry.kind === "dir" ? 0o755 : entry.kind === "symlink" ? 0o777 : 0o644));
  putOctal(block, 108, 8, 0);
  putOctal(block, 116, 8, 0);
  putOctal(block, 124, 12, size);
  putOctal(block, 136, 12, 0);
  block.fill(0x20, 148, 156);
  putText(block, 156, 1, TYPE_FLAG[entry.kind]);
  putText(block, 157, 100, entry.linkTarget ?? "");
  putText(block, 257, 6, "ustar\0");
  putText(block, 263, 2, "00");
  putText(block, 345, 155, prefix);
  let sum = 0;
  for (const byte of block) sum += byte;
  putText(block, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return block;
}

export function rawTarGz(entries: readonly RawTarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const body = entry.kind === "file" ? Buffer.from(entry.content ?? "", "utf8") : Buffer.alloc(0);
    parts.push(rawHeader(entry, body.length), body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

/** 文件清单补上逐级父目录条目（父目录在前），与正式包一样带目录条目。 */
function withParentDirs(files: readonly RawTarEntry[]): RawTarEntry[] {
  const seen = new Set<string>();
  const out: RawTarEntry[] = [];
  for (const file of files) {
    const segments = file.path.split("/").slice(0, -1);
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const dir = segments.slice(0, depth).join("/");
      if (seen.has(dir)) continue;
      seen.add(dir);
      out.push({ path: dir, kind: "dir" });
    }
    out.push(file);
  }
  return out;
}

export interface VersionTreeOptions { readonly version: string; readonly seq: number; readonly bundledKey: KeyPair; readonly buildId?: string }
/** 合成版本目录（也是包根目录）：bin/node 转到本机 node，bin/orca 与正式包同款启动脚本；app/apps/cli/src/bin.ts 只把收到的参数与 ORCA_INSTALL_ROOT 回显成 JSON；
 *  另带一条包内相对软链（同 pnpm node_modules），合法包里的界内软链不得被拒。 */
export function versionTreeEntries(o: VersionTreeOptions): RawTarEntry[] {
  const metadata = { schemaVersion: 1, version: o.version, releaseSeq: o.seq, tag: `v${o.version}`, commitSha: "c".repeat(40), target: HOST_TARGET, nodeVersion: NODE_VERSION, builtAt: "2026-12-19T00:00:00.000Z", buildId: o.buildId ?? `build-925-${o.version}` };
  const cliEcho = `process.stdout.write(JSON.stringify({ contractVersion: "verify-925", version: ${JSON.stringify(o.version)}, argv: process.argv.slice(2), installRoot: process.env.ORCA_INSTALL_ROOT ?? null }) + "\\n");\n`;
  const shim = (rel: string): RawTarEntry => ({ path: `app/shims/${rel}`, kind: "file", content: rel.endsWith(".json") ? `${JSON.stringify({ version: `snap-${o.version}`, sourceCommit: null, nodeVersion: NODE_VERSION })}\n` : "export {};\n", mode: rel.includes("pre-push") ? 0o755 : 0o644 });
  return withParentDirs([
    { path: "bin/node", kind: "file", content: `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, mode: 0o755 },
    { path: "bin/orca", kind: "file", content: '#!/bin/sh\nset -eu\nSCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$SCRIPT_DIR/node" "$SCRIPT_DIR/../app/apps/cli/src/bin.ts" "$@"\n', mode: 0o755 },
    { path: "app/apps/cli/src/bin.ts", kind: "file", content: cliEcho },
    { path: "app/apps/server/src/index.ts", kind: "file", content: "export {};\n" },
    { path: "app/apps/board/dist/index.html", kind: "file", content: `<!doctype html>\n<title>orca ${o.version}</title>\n` },
    { path: `app/${RELEASE_PUBLIC_KEY_REPO_PATH}`, kind: "file", content: pemOf(o.bundledKey) },
    { path: `app/${ORCH_TABLE_REL}`, kind: "file", content: readFileSync(join(REPO_ROOT, ORCH_TABLE_REL), "utf8") },
    { path: `app/${DEFAULTS_TOML_REPO_PATH}`, kind: "file", content: readFileSync(join(REPO_ROOT, DEFAULTS_TOML_REPO_PATH), "utf8") },
    { path: `app/node_modules/orca-${basename(DEFAULTS_TOML_REPO_PATH)}`, kind: "symlink", linkTarget: `../${DEFAULTS_TOML_REPO_PATH}` },
    ...["check-git-push.mjs", "check-outbound-github.mjs", "owner-quote.mjs", "git-push-hooks/pre-push", "manifest.json"].map(shim),
    { path: "release-metadata.json", kind: "file", content: `${JSON.stringify(metadata, null, 2)}\n` },
    ...["LICENSE", "NODE_LICENSE", "THIRD_PARTY_NOTICES.md"].map((path): RawTarEntry => ({ path, kind: "file", content: "test license text\n" })),
  ]);
}

export interface WriteReleaseOptions {
  readonly version: string;
  readonly seq: number;
  /** 清单里的 commitSha（真打包时必须是打包所用提交）。 */
  readonly commitSha?: string;
  /** 包体字节；不给就按 versionTreeEntries 合成。 */
  readonly archive?: Buffer;
  readonly bundledKey: KeyPair;
  /** 实际签名用的私钥（默认 bundledKey）。 */
  readonly signingKey?: KeyPair;
  /** 签名文件里 keyFingerprint 写谁的指纹（默认 signingKey）。 */
  readonly claimedKey?: KeyPair;
  /** 把 SHA256SUMS.txt 里本机包那一行的摘要改坏。 */
  readonly corruptChecksums?: boolean;
  /** 清单与校验和按原包算好之后，再翻转已发出包体的最后一个字节。 */
  readonly corruptArchiveAfterSigning?: boolean;
}
export interface WrittenRelease { readonly dir: string; readonly archivePath: string; readonly manifestPath: string; readonly signaturePath: string; readonly checksumsPath: string }

/** 目录式发行源：本机目标的包、release-manifest.json（四个目标同摘要）、release-manifest.sig.json 与 SHA256SUMS.txt。 */
export async function writeRelease(dir: string, o: WriteReleaseOptions): Promise<WrittenRelease> {
  const archive = o.archive ?? rawTarGz(versionTreeEntries({ version: o.version, seq: o.seq, bundledKey: o.bundledKey }));
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const manifest: ReleaseManifest = {
    schemaVersion: 1, version: o.version, releaseSeq: o.seq, tag: `v${o.version}`, commitSha: o.commitSha ?? "c".repeat(40), publishedAt: "2026-12-19T00:00:00.000Z", nodeVersion: NODE_VERSION,
    artifacts: RELEASE_TARGETS.map((target) => ({ target, filename: formatReleaseArchiveFilename(o.version, target), sha256, sizeBytes: archive.length, nodeVersion: NODE_VERSION })),
  };
  const manifestText = serializeReleaseManifest(manifest);
  const signer = o.signingKey ?? o.bundledKey;
  const signatureBase64 = sign(null, Buffer.from(buildReleaseSigningPayload(manifestText), "utf8"), signer.privateKey).toString("base64");
  const signatureText = serializeReleaseSignatureFile({
    schemaVersion: 1, algorithm: "ed25519", keyFingerprint: fingerprintOf(o.claimedKey ?? signer),
    manifestSha256: createHash("sha256").update(manifestText, "utf8").digest("hex"), signatureBase64, signedAt: "2026-12-19T00:01:00.000Z",
  });
  const sums = formatReleaseChecksums(manifest);
  const paths: WrittenRelease = {
    dir, archivePath: join(dir, formatReleaseArchiveFilename(o.version, HOST_TARGET)), manifestPath: join(dir, RELEASE_MANIFEST_FILENAME),
    signaturePath: join(dir, RELEASE_SIGNATURE_FILENAME), checksumsPath: join(dir, RELEASE_CHECKSUMS_FILENAME),
  };
  const shipped = o.corruptArchiveAfterSigning === true ? Buffer.concat([archive.subarray(0, -1), Buffer.from([(archive.at(-1) ?? 0) ^ 0xff])]) : archive;
  await mkdir(dir, { recursive: true });
  await writeFile(paths.archivePath, shipped);
  await writeFile(paths.manifestPath, manifestText, "utf8");
  await writeFile(paths.signaturePath, signatureText, "utf8");
  await writeFile(paths.checksumsPath, o.corruptChecksums === true ? sums.replaceAll(sha256, "0".repeat(64)) : sums, "utf8");
  return paths;
}

export interface ProcResult { readonly code: number | null; readonly stdout: string; readonly stderr: string }
export function runProcess(bin: string, args: readonly string[], opts: { readonly env: Readonly<Record<string, string | undefined>>; readonly cwd?: string; readonly timeoutMs: number }): Promise<ProcResult> {
  return new Promise((done) => {
    execFile(bin, [...args], { env: opts.env, cwd: opts.cwd ?? REPO_ROOT, timeout: opts.timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof err.code === "number" ? err.code : null;
      done({ code, stdout, stderr: err !== null && code === null ? `${stderr}\n${err.message}` : stderr });
    });
  });
}

export interface PackOptions { readonly outDir: string; readonly version: string; readonly seq: number; readonly publicKeyPath: string; readonly nodeBinPath: string; readonly target?: ReleaseTarget }
/** 小脚本只有几十字节，真 node 有一百多 MB；1 MiB 足够分开两者。 */
const NODE_SHIM_MAX_BYTES = 1024 * 1024;
/** 真 node 交给打包脚本，压缩、算摘要、冒烟解包全挤进同一步，机器一忙就撞时限（#1167）；stat 跟着软链看，打包时拷的也是软链指向的内容。 */
async function assertNodeShim(nodeBinPath: string): Promise<void> {
  const { size } = await stat(nodeBinPath);
  if (size <= NODE_SHIM_MAX_BYTES) return;
  throw new Error(`runReleasePackage 不收真 node 二进制（${nodeBinPath}，${String(size)} 字节）：打包请用 writeNodeShim 写的小脚本；要真 node，另起一条准备用例解开包、换掉 bin/node 再按规范 tar 重新打包（见 install.checkout-upgrade.e2e.test.ts）。`);
}

/** 黑盒跑发版打包（--local-node-bin 只收小脚本）：`node tools/release/release-package.ts --tag … --commit HEAD --seq … [--target …] --out-dir … --public-key … --local-node-bin …`。 */
export async function runReleasePackage(o: PackOptions): Promise<ProcResult & { readonly commitSha: string }> {
  await assertNodeShim(o.nodeBinPath);
  const commitSha = (await runProcess("git", ["rev-parse", "HEAD"], { env: process.env, timeoutMs: 10_000 })).stdout.trim();
  const args = [RELEASE_PACKAGE_TS, "--tag", `v${o.version}`, "--commit", commitSha, "--seq", String(o.seq), ...(o.target !== undefined ? ["--target", o.target] : []), "--out-dir", o.outDir, "--public-key", o.publicKeyPath, "--local-node-bin", o.nodeBinPath];
  return { ...(await runProcess(process.execPath, args, { env: process.env, timeoutMs: 18_000 })), commitSha };
}

/** 打包用的 --local-node-bin：一个转到本机 node 的小脚本（与 tools/release/packaging 现有 e2e 同法）。 */
export async function writeNodeShim(filePath: string): Promise<string> {
  await mkdir(resolve(filePath, ".."), { recursive: true });
  await writeFile(filePath, `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { encoding: "utf8", mode: 0o755 });
  return filePath;
}
