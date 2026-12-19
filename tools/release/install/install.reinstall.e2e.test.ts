// #925 验收预写（AC1 第二部分）：install.sh 首装打印公钥指纹并按 --expected-key-fingerprint 硬比对；落盘原子切换 current、普通文件 POSIX 启动器
// 与合法收据；已装机器重跑只认已装钉死公钥验 Ed25519 签名，换钥匙 / 伪造签名 / 降级一律拒装且 current 不动，合法新版（releaseSeq >= 已装）照常升级。
// 黑盒口径约定见 install.script.e2e.test.ts 文件头；本文件在同一个沙盒里按顺序跑（后一步依赖前一步装好的状态）。
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import {
  InstallReceiptSchema, RELEASE_CHECKSUMS_FILENAME, RELEASE_MANIFEST_FILENAME, RELEASE_SIGNATURE_FILENAME, formatReleaseArchiveFilename, parseJson, type InstallReceipt,
} from "@orca-board/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { HOST_TARGET, fingerprintOf, newKeyPair, runProcess, writeRelease, type ProcResult, type WrittenRelease } from "./install-release.e2e-helper.ts";
import {
  REFUSED, calls, createSandbox, disposeSandbox, listTree, outputOf, ownerStamp, refusalOf, runInstallSh, seedFakeTools, startReleaseServer, type ReleaseServer, type Sandbox,
} from "./install-sandbox.e2e-helper.ts";

const [KEY_A, KEY_B] = [newKeyPair(), newKeyPair()];
const FP_A = fingerprintOf(KEY_A);
const ownerBefore = ownerStamp();
let sb: Sandbox;
let server: ReleaseServer;
let rel: Readonly<Record<"v010" | "v020" | "v030KeyB" | "v031Forged" | "v015Downgrade", WrittenRelease>>;

beforeAll(async () => {
  sb = await createSandbox();
  await seedFakeTools(sb);
  server = await startReleaseServer(join(sb.root, "rel"));
  const dir = (id: string): string => join(sb.root, "rel", id);
  rel = {
    v010: await writeRelease(dir("v010"), { version: "0.1.0", seq: 1, bundledKey: KEY_A }),
    v020: await writeRelease(dir("v020"), { version: "0.2.0", seq: 2, bundledKey: KEY_A }),
    v030KeyB: await writeRelease(dir("v030"), { version: "0.3.0", seq: 3, bundledKey: KEY_B }),
    v031Forged: await writeRelease(dir("v031"), { version: "0.3.1", seq: 3, bundledKey: KEY_A, signingKey: KEY_B, claimedKey: KEY_A }),
    v015Downgrade: await writeRelease(dir("v015"), { version: "0.1.5", seq: 1, bundledKey: KEY_A }),
  };
});

afterAll(async () => {
  await server.close();
  await disposeSandbox(sb);
  expect(ownerStamp()).toEqual(ownerBefore);
});

const currentTarget = (): string => readlinkSync(join(sb.installRoot, "current"));
const currentVersion = (): string => basename(realpathSync(join(sb.installRoot, "current")));
const launcher = (): string => join(sb.binDir, "orca");
const receipt = (): InstallReceipt => parseJson(readFileSync(join(sb.installRoot, "install-receipt.json"), "utf8"), InstallReceiptSchema);
const install = (r: WrittenRelease, extra: readonly string[] = []): Promise<ProcResult> => runInstallSh(sb, ["--base-url", server.urlFor(r.dir), ...extra, "--no-setup"]);
const LauncherEchoSchema = z.object({ version: z.string(), argv: z.array(z.string()), installRoot: z.string().nullable() });
async function runLauncher(args: readonly string[]): Promise<z.infer<typeof LauncherEchoSchema>> {
  const res = await runProcess(launcher(), args, { env: sb.env, cwd: sb.root, timeoutMs: 10_000 });
  expect(res.code, outputOf(res)).toBe(0);
  return parseJson(res.stdout, LauncherEchoSchema);
}
/** 拒装后的现场：current、启动器与收据都还是 expected 那一版，被拒的版本目录没落进 versions/。 */
async function expectUntouched(expected: string, refusedVersion: string, launcherText: string): Promise<void> {
  expect(currentVersion()).toBe(expected);
  expect(receipt().version).toBe(expected);
  expect(readFileSync(launcher(), "utf8")).toBe(launcherText);
  expect(await readdir(join(sb.installRoot, "versions"))).not.toContain(refusedVersion);
}

it("AC1 first install: a wrong --expected-key-fingerprint is refused (non-zero) and nothing is installed", async () => {
  const res = await install(rel.v010, ["--expected-key-fingerprint", fingerprintOf(KEY_B)]);
  expect(refusalOf(res), outputOf(res)).toEqual(REFUSED);
  expect(await listTree(join(sb.installRoot, "versions"))).toEqual([]);
  expect(await listTree(sb.binDir)).toEqual([]);
  expect(() => lstatSync(join(sb.installRoot, "current"))).toThrow();
});

it("AC1 first install: prints the release public key fingerprint, switches current, writes a valid receipt and a wrapper launcher", async () => {
  const res = await install(rel.v010, ["--expected-key-fingerprint", FP_A]);
  expect(res.code, outputOf(res)).toBe(0);
  expect(outputOf(res)).toContain(FP_A);
  expect(lstatSync(join(sb.installRoot, "current")).isSymbolicLink()).toBe(true);
  expect(isAbsolute(currentTarget())).toBe(false);
  expect(realpathSync(join(sb.installRoot, "current"))).toBe(realpathSync(join(sb.installRoot, "versions", "0.1.0")));
  expect(receipt()).toMatchObject({ installMethod: "official-script", version: "0.1.0", releaseSeq: 1, buildId: "build-925-0.1.0" });
  const info = lstatSync(launcher());
  expect({ symlink: info.isSymbolicLink(), file: info.isFile(), exec: (info.mode & 0o111) !== 0 }).toEqual({ symlink: false, file: true, exec: true });
  const text = readFileSync(launcher(), "utf8");
  for (const needle of ["ORCA_INSTALL_ROOT", "export", "exec", "current/bin/node", "current/app/apps/cli/src/bin.ts", '"$@"']) expect(text).toContain(needle);
  expect(text).not.toMatch(/versions\//u);
  const leftovers = (await readdir(sb.installRoot)).filter((name) => !/^(?:versions|current|install-receipt\.json|staging|upgrade\.lock)$/u.test(name));
  expect(leftovers).toEqual([]);
  const stagingFiles = (await listTree(join(sb.installRoot, "staging"))).filter((p) => lstatSync(join(sb.installRoot, "staging", p)).isFile());
  expect(stagingFiles).toEqual([]);
});

it("AC1 zero sudo / zero telemetry: only the four release assets were fetched, with no query strings, and sudo was never called", () => {
  const allowed = new Set([RELEASE_CHECKSUMS_FILENAME, RELEASE_MANIFEST_FILENAME, RELEASE_SIGNATURE_FILENAME, formatReleaseArchiveFilename("0.1.0", HOST_TARGET)]);
  expect(server.requests.filter((u) => u.includes("?") || !allowed.has(basename(u)))).toEqual([]);
  expect(server.requests.some((u) => u.endsWith(".tar.gz"))).toBe(true);
  expect(calls(sb).filter((line) => line.startsWith("sudo"))).toEqual([]);
});

it("AC1 launcher: the wrapper exports ORCA_INSTALL_ROOT and execs current/bin/node with current/app/apps/cli/src/bin.ts and all arguments", async () => {
  const echo = await runLauncher(["--version", "a b", "c"]);
  expect(echo).toEqual({ version: "0.1.0", argv: ["--version", "a b", "c"], installRoot: sb.installRoot });
});

it("AC1 re-run: a package signed by a different key (self-consistent with its own bundled key) is refused; current stays", async () => {
  const before = readFileSync(launcher(), "utf8");
  const res = await install(rel.v030KeyB);
  expect(refusalOf(res), outputOf(res)).toEqual(REFUSED);
  await expectUntouched("0.1.0", "0.3.0", before);
});

it("AC1 re-run: a forged signature claiming the pinned key fingerprint is refused; current stays", async () => {
  const before = readFileSync(launcher(), "utf8");
  const res = await install(rel.v031Forged);
  expect(refusalOf(res), outputOf(res)).toEqual(REFUSED);
  await expectUntouched("0.1.0", "0.3.1", before);
});

it("AC1 re-run: a newer release signed by the pinned key upgrades (current, receipt and launcher target move to it)", async () => {
  const res = await install(rel.v020);
  expect(res.code, outputOf(res)).toBe(0);
  expect(currentVersion()).toBe("0.2.0");
  expect(isAbsolute(currentTarget())).toBe(false);
  expect(receipt()).toMatchObject({ installMethod: "official-script", version: "0.2.0", releaseSeq: 2 });
  expect((await runLauncher(["--version"])).version).toBe("0.2.0");
});

it("AC1 re-run: a downgrade (releaseSeq below the installed one) is refused and never overwrites current", async () => {
  const before = readFileSync(launcher(), "utf8");
  const res = await install(rel.v015Downgrade);
  expect(refusalOf(res), outputOf(res)).toEqual(REFUSED);
  await expectUntouched("0.2.0", "0.1.5", before);
});

it("AC1 re-run: re-installing the same releaseSeq (>= installed) is allowed", async () => {
  const res = await install(rel.v020);
  expect(res.code, outputOf(res)).toBe(0);
  expect(currentVersion()).toBe("0.2.0");
  expect((await runLauncher(["--version"])).version).toBe("0.2.0");
});
