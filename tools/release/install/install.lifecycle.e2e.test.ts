// @reads-real-docs: runReleasePackage 经 git 对象库读取 HEAD 的 docs/reference/third-party-notices.md
// #925 验收预写（AC3 全链路隔离端到端）：用 tools/release/release-package.ts --target 真打一版本机包 v0.1.0，再把它的 release-metadata.json 改成
// v0.2.0 / releaseSeq 2 后按规范 tar 重新打包，两版都用现生成的测试钥匙签名；然后在隔离 ORCA_HOME + ORCA_ISOLATED_RUN=1 的一次性沙盒里按顺序真跑：
// `sh install.sh` 全新安装（核验指纹、包装启动器、收据）→ `orca setup` + `orca doctor` → `orca upgrade` 升到 v0.2.0 → `orca upgrade --rollback --yes`
// 退回 → `orca uninstall --yes`（<install_root> 删空、配置与库保留、5 项防泄露替身 / 运行时 / 私人词文件原样保留且 <shimsDir>/runtime/node 仍可执行）
// → 重装后 `orca uninstall --purge --yes`（数据清除、防泄露原样保留）。orca 一律经已装启动器 `<binDir>/orca` 调用；常驻服务走沙盒 PATH 上的假
// launchctl / systemctl（见 install-sandbox.e2e-helper.ts），它拉起的是沙盒里 current 指向那一版的真后台。黑盒口径约定见 install.script.e2e.test.ts
// 文件头；本文件各步依赖前一步，按顺序执行（打包放在第 0 步测试里，不在钩子里）。
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, join } from "node:path";
import { InstallReceiptSchema, InstalledReleaseMetadataSchema, RELEASE_METADATA_FILENAME, formatReleaseArchiveFilename, parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { extractStrictTarGz, packDirectoryToStrictTarGz } from "../packaging/tar-fs.ts";
import { HOST_TARGET, fingerprintOf, newKeyPair, pemOf, runProcess, runReleasePackage, writeNodeShim, writeRelease, type WrittenRelease } from "./install-release.e2e-helper.ts";
import { createSandbox, disposeSandbox, listTree, outputOf, ownerStamp, runInstallSh, runOrca, seedFakeTools, startReleaseServer, type ReleaseServer, type Sandbox } from "./install-sandbox.e2e-helper.ts";

const KEY = newKeyPair();
const FP = fingerprintOf(KEY);
const ownerBefore = ownerStamp();
let sb: Sandbox;
let server: ReleaseServer;
let v1: WrittenRelease;
let v2: WrittenRelease;
let hostPack: { readonly archivePath: string; readonly commitSha: string };
let guardedBefore: ReadonlyMap<string, string>;

const freePort = (): Promise<number> => new Promise((done, fail) => {
  const probe = createServer().once("error", fail).listen(0, "127.0.0.1", () => {
    const address = probe.address();
    probe.close(() => { if (address === null || typeof address === "string") fail(new Error("port probe")); else done(address.port); });
  });
});

beforeAll(async () => {
  sb = await createSandbox();
  await seedFakeTools(sb);
  sb.env["ORCA_PORT"] = String(await freePort());
  for (const dir of new Set([sb.rt.configDir, sb.rt.accountConfigDir])) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "gitleaks-private.toml"), 'title = "owner private words"\n', { mode: 0o600 });
    await writeFile(join(dir, "owner-quote-exclude.txt"), "# owner quote exclusions\n", { mode: 0o600 });
  }
  server = await startReleaseServer(join(sb.root, "rel"));
});

afterAll(async () => {
  await server.close();
  await disposeSandbox(sb);
  expect(ownerStamp()).toEqual(ownerBefore);
});

const ChecksSchema = z.looseObject({ checks: z.array(z.looseObject({ id: z.string(), status: z.string() })) });
const statusOf = (stdout: string, ids: readonly string[]): Record<string, string> => {
  const checks = parseJson(stdout, ChecksSchema).checks;
  return Object.fromEntries(ids.map((id) => [id, checks.find((c) => c.id === id)?.status ?? "missing"]));
};
const HealthSchema = z.looseObject({ ok: z.boolean(), releaseVersion: z.string().nullable(), buildId: z.string().nullable() });
const health = async (): Promise<z.infer<typeof HealthSchema>> =>
  parseJson(await (await fetch(`http://127.0.0.1:${sb.env["ORCA_PORT"] ?? ""}/health`)).text(), HealthSchema);
const currentVersion = (): string => basename(realpathSync(join(sb.installRoot, "current")));
const receipt = (): z.infer<typeof InstallReceiptSchema> => parseJson(readFileSync(join(sb.installRoot, "install-receipt.json"), "utf8"), InstallReceiptSchema);
const runtimeNode = (): string => join(sb.shimsDir, "runtime", "node");
const privateWordFiles = (): readonly string[] => [...new Set([sb.rt.configDir, sb.rt.accountConfigDir])].flatMap((d) => [join(d, "gitleaks-private.toml"), join(d, "owner-quote-exclude.txt")]);

/** 5 项受保护对象（git / gh 替身、整个 shimsDir、两份私人词文件）逐文件的类型 + 权限 + 内容摘要。 */
async function guardedSnapshot(): Promise<ReadonlyMap<string, string>> {
  const out = new Map<string, string>();
  const describeEntry = (full: string): string => {
    const info = lstatSync(full);
    if (info.isSymbolicLink()) return `link:${readlinkSync(full)}`;
    if (info.isDirectory()) return "dir";
    return `file:${(info.mode & 0o7777).toString(8)}:${createHash("sha256").update(readFileSync(full)).digest("hex")}`;
  };
  for (const full of [join(sb.binDir, "git"), join(sb.binDir, "gh"), ...privateWordFiles()]) out.set(full, existsSync(full) ? describeEntry(full) : "absent");
  for (const rel of await listTree(sb.shimsDir)) out.set(join(sb.shimsDir, rel), describeEntry(join(sb.shimsDir, rel)));
  return out;
}
async function expectShimRuntimeAlive(): Promise<void> {
  const info = lstatSync(runtimeNode());
  expect({ file: info.isFile(), exec: (info.mode & 0o111) !== 0 }).toEqual({ file: true, exec: true });
  expect((await runProcess(runtimeNode(), ["--version"], { env: sb.env, timeoutMs: 5_000 })).stdout.trim()).toBe(`v${process.versions.node}`);
  for (const shim of ["git", "gh"]) expect(readFileSync(join(sb.binDir, shim), "utf8")).toContain(runtimeNode());
}

it("AC3 chain 0/6: release-package.ts --target packs the host v0.1.0 bundle, which is then signed", async () => {
  const work = join(sb.root, "pack");
  await mkdir(work, { recursive: true });
  await writeFile(join(work, "release-signing.pub.pem"), pemOf(KEY));
  const packed = await runReleasePackage({ outDir: join(work, "out"), version: "0.1.0", seq: 1, publicKeyPath: join(work, "release-signing.pub.pem"), nodeBinPath: await writeNodeShim(join(work, "node-shim")), target: HOST_TARGET });
  expect(packed.code, `${packed.stdout}\n${packed.stderr}`).toBe(0);
  const archive1 = join(work, "out", formatReleaseArchiveFilename("0.1.0", HOST_TARGET));
  v1 = await writeRelease(join(sb.root, "rel", "0.1.0"), { version: "0.1.0", seq: 1, bundledKey: KEY, archive: await readFile(archive1), commitSha: packed.commitSha });
  hostPack = { archivePath: archive1, commitSha: packed.commitSha };
});

// Deriving v0.2.0 is its own step so that packing alone stays inside the e2e timeout.
it("AC3 chain 0/6: a signed v0.2.0 is derived from the packed v0.1.0 bundle", async () => {
  const work = join(sb.root, "pack");
  const tree = join(work, "v2-tree");
  await extractStrictTarGz(hostPack.archivePath, tree);
  const meta = parseJson(await readFile(join(tree, RELEASE_METADATA_FILENAME), "utf8"), InstalledReleaseMetadataSchema);
  expect(meta).toMatchObject({ version: "0.1.0", releaseSeq: 1 });
  await writeFile(join(tree, RELEASE_METADATA_FILENAME), `${JSON.stringify({ ...meta, version: "0.2.0", releaseSeq: 2, tag: "v0.2.0" }, null, 2)}\n`, { mode: 0o644 });
  await packDirectoryToStrictTarGz(tree, join(work, "v2.tar.gz"));
  v2 = await writeRelease(join(sb.root, "rel", "0.2.0"), { version: "0.2.0", seq: 2, bundledKey: KEY, archive: await readFile(join(work, "v2.tar.gz")), commitSha: hostPack.commitSha });
});

it("AC3 chain 1/6: install.sh does a fresh install of v0.1.0 from the loopback release (fingerprint, wrapper launcher, receipt)", async () => {
  const res = await runInstallSh(sb, ["--base-url", server.urlFor(v1.dir), "--expected-key-fingerprint", FP, "--no-setup"]);
  expect(res.code, outputOf(res)).toBe(0);
  expect(outputOf(res)).toContain(FP);
  expect(currentVersion()).toBe("0.1.0");
  expect(lstatSync(join(sb.binDir, "orca")).isSymbolicLink()).toBe(false);
  expect(receipt()).toMatchObject({ installMethod: "official-script", version: "0.1.0", releaseSeq: 1 });
});

it("AC3 chain 2/6: orca setup installs the bundled shims + service, then orca doctor reports a healthy managed install", async () => {
  const setup = await runOrca(sb, ["setup", "--non-interactive", "--skip-tailscale", "--skip-pair", "--json"]);
  expect(setup.code, outputOf(setup)).toBe(0);
  expect(statusOf(setup.stdout, ["leak_guard_shims", "service"])).toEqual({ leak_guard_shims: "pass", service: "pass" });
  await expectShimRuntimeAlive();
  expect(existsSync(join(sb.shimsDir, "bin", "gitleaks"))).toBe(true);
  const doctor = await runOrca(sb, ["doctor", "--json"]);
  const ids = ["install_receipt", "install_layout", "external_package_manager", "leak_guard_shims", "gitleaks", "service", "health"];
  expect(statusOf(doctor.stdout, ids), outputOf(doctor)).toEqual(Object.fromEntries(ids.map((id) => [id, "pass"])));
  expect(await health()).toMatchObject({ ok: true, releaseVersion: "0.1.0", buildId: receipt().buildId });
});

it("AC3 chain 3/6: orca upgrade --yes moves the running service to the signed v0.2.0 package", async () => {
  const res = await runOrca(sb, ["upgrade", "--yes", "--archive", v2.archivePath, "--manifest", v2.manifestPath, "--signature", v2.signaturePath]);
  expect(res.code, outputOf(res)).toBe(0);
  expect(currentVersion()).toBe("0.2.0");
  expect(receipt()).toMatchObject({ version: "0.2.0", releaseSeq: 2 });
  expect(await health()).toMatchObject({ ok: true, releaseVersion: "0.2.0" });
});

it("AC3 chain 4/6: orca upgrade --rollback --yes returns current and the running service to v0.1.0", async () => {
  const res = await runOrca(sb, ["upgrade", "--rollback", "--yes"]);
  expect(res.code, outputOf(res)).toBe(0);
  expect(currentVersion()).toBe("0.1.0");
  expect(await health()).toMatchObject({ ok: true, releaseVersion: "0.1.0" });
});

it("AC3 chain 5/6: orca uninstall --yes empties <install_root>, keeps config + database, leaves every leak-guard item untouched and runnable", async () => {
  guardedBefore = await guardedSnapshot();
  expect([...guardedBefore.values()].filter((v) => v === "absent")).toEqual([]);
  const keep = [sb.rt.configFile, sb.rt.dbFile];
  expect(keep.filter((p) => !existsSync(p))).toEqual([]);
  const res = await runOrca(sb, ["uninstall", "--yes"]);
  expect(res.code, outputOf(res)).toBe(0);
  expect(await listTree(sb.installRoot)).toEqual([]);
  expect(existsSync(join(sb.binDir, "orca"))).toBe(false);
  expect(existsSync(sb.servicePidFile)).toBe(false);
  expect(keep.filter((p) => !existsSync(p))).toEqual([]);
  expect(await guardedSnapshot()).toEqual(guardedBefore);
  await expectShimRuntimeAlive();
});

it("AC3 chain 6/6: after a fresh re-install, orca uninstall --purge --yes clears data but still preserves all leak-guard items", async () => {
  const reinstall = await runInstallSh(sb, ["--base-url", server.urlFor(v1.dir), "--expected-key-fingerprint", FP, "--no-setup"]);
  expect(reinstall.code, outputOf(reinstall)).toBe(0);
  const res = await runOrca(sb, ["uninstall", "--purge", "--yes"]);
  expect(res.code, outputOf(res)).toBe(0);
  expect([sb.rt.dbFile, sb.rt.configFile, sb.rt.credentialsFile].filter((p) => existsSync(p))).toEqual([]);
  expect(existsSync(sb.rt.backupsDir) ? await readdir(sb.rt.backupsDir) : []).toEqual([]);
  expect(await listTree(sb.installRoot)).toEqual([]);
  expect(existsSync(join(sb.binDir, "orca"))).toBe(false);
  expect(await guardedSnapshot()).toEqual(guardedBefore);
  await expectShimRuntimeAlive();
});
