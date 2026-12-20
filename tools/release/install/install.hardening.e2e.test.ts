// #925 第 2 轮加固验收：真实家目录隔离拒跑、包外公钥指纹硬比对防恶意包自证、
// 包外 Ed25519 验签（宿主机 node / OpenSSL 3+）在执行候选 bin/node 前拦下伪造签名，
// 以及缺少 release-metadata.json buildId 直接拒装（不走 index.html 不同源兜底）。
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, symlink } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import {
  fingerprintOf,
  newKeyPair,
  rawTarGz,
  runProcess,
  versionTreeEntries,
  writeRelease,
  type RawTarEntry,
} from "./install-release.e2e-helper.ts";
import {
  REFUSED,
  createSandbox,
  disposeSandbox,
  outputOf,
  ownerStamp,
  refusalOf,
  runInstallSh,
  seedFakeTools,
  startReleaseServer,
  type Env,
  type ReleaseServer,
  type Sandbox,
} from "./install-sandbox.e2e-helper.ts";

const KEY_A = newKeyPair();
const KEY_B = newKeyPair();
const FP_A = fingerprintOf(KEY_A);
const FP_B = fingerprintOf(KEY_B);
const VERSION = "0.1.0";
const opened: { sb: Sandbox; server?: ReleaseServer }[] = [];
const ownerBefore = ownerStamp();

afterEach(async () => {
  for (const { sb, server } of opened.splice(0)) {
    if (server !== undefined) await server.close();
    await disposeSandbox(sb);
  }
  expect(ownerStamp()).toEqual(ownerBefore);
});

function withSentinelNode(entries: readonly RawTarEntry[], sentinelPath: string): RawTarEntry[] {
  const fakeNode = `#!/bin/sh\necho pwned > '${sentinelPath}'\necho "Release public key SHA-256 fingerprint: ${FP_B}"\nexit 0\n`;
  return entries.map((entry) =>
    entry.path === "bin/node" ? { ...entry, content: fakeNode, mode: 0o755 } : entry,
  );
}

function withoutBuildId(entries: readonly RawTarEntry[]): RawTarEntry[] {
  return entries.map((entry) => {
    if (entry.path !== "release-metadata.json") return entry;
    const record = parseJson(entry.content ?? "{}", z.record(z.string(), z.unknown()));
    const rest = Object.fromEntries(Object.entries(record).filter(([key]) => key !== "buildId"));
    return { ...entry, content: `${JSON.stringify(rest, null, 2)}\n` };
  });
}

async function setupWithHostNode(sb: Sandbox): Promise<Env> {
  const hostNodeBin = join(sb.root, "host-node-bin");
  await mkdir(hostNodeBin, { recursive: true });
  await symlink(process.execPath, join(hostNodeBin, "node"));
  return { ...sb.env, PATH: `${hostNodeBin}:${sb.env["PATH"] ?? "/usr/bin:/bin"}` };
}

async function findEd25519Openssl(): Promise<string | null> {
  for (const candidate of ["/opt/homebrew/bin/openssl", "/usr/bin/openssl", "/usr/local/bin/openssl"]) {
    if (!existsSync(candidate)) continue;
    const probe = await runProcess(candidate, ["pkeyutl", "-help"], {
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 5_000,
    });
    if (`${probe.stdout}\n${probe.stderr}`.includes("-rawin")) return candidate;
  }
  return null;
}

it("refuses in isolated mode when HOME is sandboxed but --install-dir targets os.userInfo().homedir", async () => {
  const sb = await createSandbox("orca-hardening-home-");
  await seedFakeTools(sb);
  opened.push({ sb });
  const realHomeInstallDir = join(userInfo().homedir, ".local", "share", "orca-board");
  const res = await runInstallSh(sb, [
    "--install-dir",
    realHomeInstallDir,
    "--base-url",
    "http://127.0.0.1:1",
    "--expected-key-fingerprint",
    FP_A,
    "--no-setup",
  ]);
  expect(refusalOf(res), outputOf(res)).toEqual(REFUSED);
  expect(outputOf(res)).toContain("protected directory");
  expect(ownerStamp()).toEqual(ownerBefore);
});

it("verifies --expected-key-fingerprint outside the archive before executing candidate bin/node", async () => {
  const sb = await createSandbox("orca-hardening-fp-");
  await seedFakeTools(sb);
  const server = await startReleaseServer(join(sb.root, "rel"));
  opened.push({ sb, server });
  const sentinel = join(sb.root, "fp-node-executed.sentinel");
  const archive = rawTarGz(withSentinelNode(versionTreeEntries({ version: VERSION, seq: 1, bundledKey: KEY_A }), sentinel));
  const rel = await writeRelease(join(sb.root, "rel", "r1"), { version: VERSION, seq: 1, bundledKey: KEY_A, archive });

  const res = await runInstallSh(sb, [
    "--base-url",
    server.urlFor(rel.dir),
    "--expected-key-fingerprint",
    FP_B,
    "--no-setup",
  ]);
  expect(refusalOf(res), outputOf(res)).toEqual(REFUSED);
  expect(outputOf(res)).toContain(FP_A);
  expect(outputOf(res)).toContain("fingerprint mismatch");
  expect(existsSync(sentinel)).toBe(false);
});

it("rejects a forged signature using host node before executing candidate bin/node", async () => {
  const sb = await createSandbox("orca-hardening-node-");
  await seedFakeTools(sb);
  const server = await startReleaseServer(join(sb.root, "rel"));
  opened.push({ sb, server });
  const sentinel = join(sb.root, "node-sig-executed.sentinel");
  const archive = rawTarGz(withSentinelNode(versionTreeEntries({ version: VERSION, seq: 1, bundledKey: KEY_A }), sentinel));
  const rel = await writeRelease(join(sb.root, "rel", "r1"), {
    version: VERSION,
    seq: 1,
    bundledKey: KEY_A,
    signingKey: KEY_B,
    claimedKey: KEY_A,
    archive,
  });
  const env = await setupWithHostNode(sb);
  const res = await runInstallSh(
    sb,
    ["--base-url", server.urlFor(rel.dir), "--expected-key-fingerprint", FP_A, "--no-setup"],
    env,
  );
  expect(refusalOf(res), outputOf(res)).toEqual(REFUSED);
  expect(outputOf(res)).toContain("Ed25519 verification failed");
  expect(existsSync(sentinel)).toBe(false);
});

async function setupOpensslOnlyEnv(sb: Sandbox, opensslBin: string): Promise<Env> {
  const extBin = join(sb.root, "ext-openssl-bin");
  await mkdir(extBin, { recursive: true });
  await symlink(opensslBin, join(extBin, "openssl"));
  const sysDirs: string[] = [];
  for (const dir of ["/usr/bin", "/bin"]) {
    if (!existsSync(join(dir, "node"))) {
      sysDirs.push(dir);
      continue;
    }
    const filtered = join(sb.root, `no-node-${dir.slice(1).replaceAll("/", "-")}`);
    await mkdir(filtered, { recursive: true });
    for (const entry of await readdir(dir)) {
      if (entry === "node") continue;
      await symlink(join(dir, entry), join(filtered, entry));
    }
    sysDirs.push(filtered);
  }
  return { ...sb.env, PATH: `${extBin}:${sb.fakeBin}:${sysDirs.join(":")}` };
}

it("rejects a forged signature using external OpenSSL 3+ without host node before executing candidate bin/node", async () => {
  const opensslBin = await findEd25519Openssl();
  if (opensslBin === null) return;
  const sb = await createSandbox("orca-hardening-ssl-");
  await seedFakeTools(sb);
  const server = await startReleaseServer(join(sb.root, "rel"));
  opened.push({ sb, server });
  const sentinel = join(sb.root, "ssl-sig-executed.sentinel");
  const archive = rawTarGz(withSentinelNode(versionTreeEntries({ version: VERSION, seq: 1, bundledKey: KEY_A }), sentinel));
  const rel = await writeRelease(join(sb.root, "rel", "r1"), {
    version: VERSION,
    seq: 1,
    bundledKey: KEY_A,
    signingKey: KEY_B,
    claimedKey: KEY_A,
    archive,
  });
  const env = await setupOpensslOnlyEnv(sb, opensslBin);
  const res = await runInstallSh(
    sb,
    ["--base-url", server.urlFor(rel.dir), "--expected-key-fingerprint", FP_A, "--no-setup"],
    env,
  );
  expect(refusalOf(res), outputOf(res)).toEqual(REFUSED);
  expect(outputOf(res)).toContain("orca-board install error: Ed25519 verification failed");
  expect(existsSync(sentinel)).toBe(false);
});

it("installs a validly signed release using external OpenSSL 3+ without host node", async () => {
  const opensslBin = await findEd25519Openssl();
  if (opensslBin === null) return;
  const sb = await createSandbox("orca-hardening-ssl-ok-");
  await seedFakeTools(sb);
  const server = await startReleaseServer(join(sb.root, "rel"));
  opened.push({ sb, server });
  const rel = await writeRelease(join(sb.root, "rel", "r1"), { version: VERSION, seq: 1, bundledKey: KEY_A });
  const env = await setupOpensslOnlyEnv(sb, opensslBin);
  const res = await runInstallSh(
    sb,
    ["--base-url", server.urlFor(rel.dir), "--expected-key-fingerprint", FP_A, "--no-setup"],
    env,
  );
  expect(res.code, outputOf(res)).toBe(0);
  expect(outputOf(res)).not.toContain("no external Ed25519 verifier found");
  const receiptPath = join(sb.installRoot, "install-receipt.json");
  expect(existsSync(receiptPath)).toBe(true);
  expect(existsSync(join(sb.binDir, "orca"))).toBe(true);
  const receipt = parseJson(await readFile(receiptPath, "utf8"), z.object({ version: z.string(), releaseSeq: z.number() }));
  expect(receipt.version).toBe(VERSION);
  expect(receipt.releaseSeq).toBe(1);
});

it("refuses installation when release-metadata.json is missing buildId (no index.html fallback)", async () => {
  const sb = await createSandbox("orca-hardening-buildid-");
  await seedFakeTools(sb);
  const server = await startReleaseServer(join(sb.root, "rel"));
  opened.push({ sb, server });
  const archive = rawTarGz(withoutBuildId(versionTreeEntries({ version: VERSION, seq: 1, bundledKey: KEY_A })));
  const rel = await writeRelease(join(sb.root, "rel", "r1"), { version: VERSION, seq: 1, bundledKey: KEY_A, archive });
  const res = await runInstallSh(sb, [
    "--base-url",
    server.urlFor(rel.dir),
    "--expected-key-fingerprint",
    FP_A,
    "--no-setup",
  ]);
  expect(refusalOf(res), outputOf(res)).toEqual(REFUSED);
  expect(outputOf(res)).toContain("buildId");
});

it("prints honest fallback note when only LibreSSL is available without host node (if present)", async () => {
  const libressl = "/usr/bin/openssl";
  if (!existsSync(libressl)) return;
  const probe = await runProcess(libressl, ["version"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 5_000 });
  if (!probe.stdout.includes("LibreSSL")) return;
  const sb = await createSandbox("orca-hardening-libressl-");
  await seedFakeTools(sb);
  const server = await startReleaseServer(join(sb.root, "rel"));
  opened.push({ sb, server });
  const rel = await writeRelease(join(sb.root, "rel", "r1"), { version: VERSION, seq: 1, bundledKey: KEY_A });
  const res = await runInstallSh(sb, [
    "--base-url",
    server.urlFor(rel.dir),
    "--expected-key-fingerprint",
    FP_A,
    "--no-setup",
  ]);
  expect(res.code, outputOf(res)).toBe(0);
  expect(outputOf(res)).toContain("no external Ed25519 verifier found");
});
