// @reads-real-docs: runReleasePackage 经 git 对象库读取 HEAD 的 docs/reference/third-party-notices.md
// #1111 验收预写（AC1 + AC2）：`orca upgrade --from-checkout` 免 .tar.gz 往返直装，黑盒全链路。在隔离 ORCA_HOME + ORCA_ISOLATED_RUN=1 的一次性沙盒
// （install-sandbox.e2e-helper.ts）里按顺序真跑：tools/release/release-package.ts 打本机包 v0.1.0（用小脚本顶替 node）
// → 解开包，把 bin/node 换成跑测试这份 node 的零拷贝克隆（真 node 二进制），按规范 tar 重新打包并签名（单独占一条准备用例，不跟打包挤同一条的时限，#1167）
// → `sh install.sh` 装上 → `orca setup` 装替身与常驻服务（假 launchctl / systemctl 拉起真后台）→ 已装启动器 `<binDir>/orca upgrade --from-checkout <检出> --yes`
// （检出是当前仓库同一提交的本地克隆，走默认打包路径）→ `orca upgrade --rollback --yes`。各步依赖前一步，按顺序执行（打包放在测试里，不在钩子里）；
// 写盘观察在准备第 3 步末尾开始，升级单独占一条用例，观察收尾（等迟到事件、整树记账）与指纹放在第一条 AC1 里，免得几件事挤进同一条的 20 秒。
// 对实现只做这几条黑盒约定（其余一概不锁）：
// 1. 「源 Node 二进制」= 正在跑 orca 的那份 node，即已装版本 `<install_root>/versions/0.1.0/bin/node`（与安装根同一文件系统，权限 0755）。
// 2. AC1「复用底层存储」按硬链接认：新版本目录 bin/node 与源 node 同 dev + 同 inode（工单「要做」写明同盘优先硬链接），源文件内容、权限、修改时间不变；
//    升级全程（ORCA_HOME 与沙盒临时目录 TMPDIR）不出现任何 .tar.gz / .tgz。
// 3. AC1「写盘量下降 70% 以上」：本次升级新写入的独立字节数 ≤ 旧路径最低写入量的 30%。旧路径最低写入量 = 源 node 大小 + 新版本目录其余普通文件总大小
//    （「把整个版本目录从包里解出来一次」；旧路径实际还多写 .tar.gz、打包目录里的 node 拷贝与冒烟解包，所以这是对旧路径最宽松的下限）。新写入按 inode 记账：
//    升级前已有的文件与硬链接回它们的不算，升级结束时 ORCA_HOME 与 TMPDIR 里新出现的每个文件按长度记一次（见 install-checkout.e2e-helper.ts 的 WriteObserver）。
// 4. 直装版本目录与同一提交的正式包（install.sh 装好的 versions/0.1.0）结构一致：相对路径、类型、权限、软链目标相同，除 bin/node 与 release-metadata.json 外
//    逐字节相同；release-metadata.json 是合法检出版元数据（version = tag = checkout-<HEAD 前 12 位>、releaseSeq = null、commitSha = HEAD、本机 target、buildId 同正式包）。
// 5. AC2：直装版本目录照常走完升级预检、停旧起新与三点核对（真后台 /health 报新版本与 buildId）；旧版本清理删掉过期的 0.0.9（其 bin/node 与在用版本共用 inode，
//    模拟上一次直装留下的），不伤在用与上一版的 bin/node；防泄露替身绑到新版快照（快照文件只读）且替身运行时 node 能跑；随后 --rollback 退回 0.1.0。
import { readFileSync, realpathSync } from "node:fs";
import { link, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, join } from "node:path";
import { InstallReceiptSchema, InstalledReleaseMetadataSchema, RELEASE_METADATA_FILENAME, formatReleaseArchiveFilename, parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { extractStrictTarGz, packDirectoryToStrictTarGz } from "../packaging/tar-fs.ts";
import { WriteObserver, checkoutUpgradeEnv, cloneCheckout, cloneHostNode, contentOf, inodeTree, sameInode, stampFile, type FileStamp } from "./install-checkout.e2e-helper.ts";
import { HOST_TARGET, fingerprintOf, newKeyPair, pemOf, runProcess, runReleasePackage, writeNodeShim, writeRelease, type ProcResult, type WrittenRelease } from "./install-release.e2e-helper.ts";
import { createSandbox, disposeSandbox, outputOf, ownerStamp, runInstallSh, runOrca, seedFakeTools, startReleaseServer, type ReleaseServer, type Sandbox } from "./install-sandbox.e2e-helper.ts";

const KEY = newKeyPair();
const [OLD, STALE] = ["0.1.0", "0.0.9"] as const;
const ownerBefore = ownerStamp();
let sb: Sandbox;
let server: ReleaseServer;
/** 准备第 1 步打出来的包（bin/node 还是小脚本）。 */
let shimPack: { readonly archivePath: string; readonly commitSha: string };
let v1: WrittenRelease;
interface Chain {
  readonly sha: string; readonly checkout: string; readonly env: Record<string, string>; readonly srcNode: string; readonly srcBefore: FileStamp;
  readonly versionId: string; readonly newDir: string; readonly observer: WriteObserver;
}
let chain: Chain;
/** 建好一样就登记一样，收尾按相反顺序逐个做：前面哪一步失败，都只收已经建好的。 */
const cleanups: (() => void | Promise<void>)[] = [];
/** 第一条没过的准备用例：后面的用例直接报它，不再各自抛读不到属性的错，盖住真正的原因。 */
let failedSetup: string | undefined;

const freePort = (): Promise<number> => new Promise((done, fail) => {
  const probe = createServer().once("error", fail).listen(0, "127.0.0.1", () => {
    const address = probe.address();
    probe.close(() => { if (address === null || typeof address === "string") fail(new Error("port probe")); else done(address.port); });
  });
});

beforeAll(async () => {
  sb = await createSandbox("orca-verify-1111-");
  cleanups.push(() => disposeSandbox(sb));
  await seedFakeTools(sb);
  sb.env["ORCA_PORT"] = String(await freePort());
  for (const dir of new Set([sb.rt.configDir, sb.rt.accountConfigDir])) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "gitleaks-private.toml"), 'title = "owner private words"\n', { mode: 0o600 });
    await writeFile(join(dir, "owner-quote-exclude.txt"), "# owner quote exclusions\n", { mode: 0o600 });
  }
  server = await startReleaseServer(join(sb.root, "rel"));
  cleanups.push(() => server.close());
});

beforeEach(({ task, onTestFailed }) => {
  if (failedSetup !== undefined) throw new Error(`not run: an earlier step failed first (${failedSetup})`);
  if (task.name.startsWith("setup ")) onTestFailed(() => { failedSetup ??= task.name; });
});

afterAll(async () => {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch (err: unknown) {
      failures.push(err);
    }
  }
  expect(failures).toEqual([]);
  expect(ownerStamp()).toEqual(ownerBefore);
});

const HealthSchema = z.looseObject({ ok: z.boolean(), releaseVersion: z.string().nullable(), buildId: z.string().nullable() });
const health = async (): Promise<z.infer<typeof HealthSchema>> =>
  parseJson(await (await fetch(`http://127.0.0.1:${sb.env["ORCA_PORT"] ?? ""}/health`)).text(), HealthSchema);
const currentVersion = (): string => basename(realpathSync(join(sb.installRoot, "current")));
const versionDir = (id: string): string => join(sb.installRoot, "versions", id);
const nodeVersionOf = async (bin: string): Promise<string> => (await runProcess(bin, ["--version"], { env: sb.env, timeoutMs: 10_000 })).stdout.trim();
const metaOf = (dir: string): z.infer<typeof InstalledReleaseMetadataSchema> => parseJson(readFileSync(join(dir, RELEASE_METADATA_FILENAME), "utf8"), InstalledReleaseMetadataSchema);

it("setup 1/4 (for AC1/AC2): release-package.ts packs the host v0.1.0 bundle with a small script standing in for node", async () => {
  const work = join(sb.root, "pack");
  await mkdir(work, { recursive: true });
  await writeFile(join(work, "release-signing.pub.pem"), pemOf(KEY));
  const packed = await runReleasePackage({ outDir: join(work, "out"), version: OLD, seq: 1, publicKeyPath: join(work, "release-signing.pub.pem"), nodeBinPath: await writeNodeShim(join(work, "node-shim")), target: HOST_TARGET });
  expect(packed.code, outputOf(packed)).toBe(0);
  shimPack = { archivePath: join(work, "out", formatReleaseArchiveFilename(OLD, HOST_TARGET)), commitSha: packed.commitSha };
});

it("setup 2/4 (for AC1/AC2): the v0.1.0 bundle gets a real node binary as bin/node, is repacked as a strict tar and signed", async () => {
  const work = join(sb.root, "repack");
  const [tree, archivePath] = [join(work, "tree"), join(work, "real-node.tar.gz")];
  await extractStrictTarGz(shimPack.archivePath, tree);
  await cloneHostNode(join(tree, "bin", "node"));
  await packDirectoryToStrictTarGz(tree, archivePath);
  const [archive, shimArchive] = [await readFile(archivePath), await stat(shimPack.archivePath)];
  expect(archive.length, "the repacked archive must carry the real node binary").toBeGreaterThan(shimArchive.size);
  v1 = await writeRelease(join(sb.root, "rel", OLD), { version: OLD, seq: 1, bundledKey: KEY, archive, commitSha: shimPack.commitSha });
});

it("setup 3/4 (for AC1/AC2): install.sh + orca setup bring up v0.1.0 with the real node binary; a stale 0.0.9 shares its bin/node storage; a clean checkout of the same commit is cloned; the write observer starts", async () => {
  const install = await runInstallSh(sb, ["--base-url", server.urlFor(v1.dir), "--expected-key-fingerprint", fingerprintOf(KEY), "--no-setup"]);
  expect(install.code, outputOf(install)).toBe(0);
  const setup = await runOrca(sb, ["setup", "--non-interactive", "--skip-tailscale", "--skip-pair", "--json"]);
  expect(setup.code, outputOf(setup)).toBe(0);
  expect({ current: currentVersion(), health: (await health()).releaseVersion }).toEqual({ current: OLD, health: OLD });
  const [sha, srcNode] = [shimPack.commitSha, join(versionDir(OLD), "bin", "node")];
  const staleBin = join(versionDir(STALE), "bin");
  await mkdir(staleBin, { recursive: true }).then(() => link(srcNode, join(staleBin, "node")));
  await writeFile(join(versionDir(STALE), RELEASE_METADATA_FILENAME), `${JSON.stringify({ ...metaOf(versionDir(OLD)), version: STALE, tag: `v${STALE}` }, null, 2)}\n`);
  const [srcBefore, hostNode] = await Promise.all([stampFile(srcNode), stampFile(realpathSync(process.execPath))]);
  expect({ perm: srcBefore.perm, sha256: srcBefore.sha256 }, "installed bin/node must be the real node binary").toEqual({ perm: 0o755, sha256: hostNode.sha256 });
  const versionId = `checkout-${sha.slice(0, 12)}`;
  const observer = new WriteObserver([sb.orcaHome, sb.env["TMPDIR"] ?? join(sb.root, "tmp")]);
  cleanups.push(() => { observer.stop(); });
  chain = {
    sha, checkout: await cloneCheckout(join(sb.root, "checkout"), sha, pemOf(KEY)), env: await checkoutUpgradeEnv(sb.env, sb.fakeBin, join(sb.root, "tool-bin")),
    srcNode, srcBefore, versionId, newDir: versionDir(versionId), observer,
  };
  await observing();
});

let observerStarted: Promise<void> | undefined;
let upgradePromise: Promise<ProcResult> | undefined;
let settledPromise: Promise<ProcResult> | undefined;
/** 写盘观察只开一次（准备第 3 步末尾，升级开始之前）。 */
const observing = (): Promise<void> => (observerStarted ??= chain.observer.start());
/** 只升级一次（准备第 4 步承担耗时）：开着写盘观察，经已装启动器调用。 */
function upgraded(): Promise<ProcResult> {
  upgradePromise ??= observing().then(() =>
    runProcess(join(sb.binDir, "orca"), ["upgrade", "--from-checkout", chain.checkout, "--yes"], { env: chain.env, cwd: sb.root, timeoutMs: 19_000 }));
  return upgradePromise;
}
/** 升级之后观察只收尾一次（等迟到的事件送齐、整树按 inode 记账，再关 watch）；第一条用到它的测试承担耗时。 */
function settled(): Promise<ProcResult> {
  settledPromise ??= upgraded().then(async (res) => {
    await chain.observer.checkpoint();
    chain.observer.stop();
    return res;
  });
  return settledPromise;
}

it("setup 4/4 (for AC1/AC2): the installed launcher runs `orca upgrade --from-checkout <checkout> --yes` once, with the write observer on", async () => {
  const res = await upgraded();
  expect(res.code, outputOf(res)).toBe(0);
});

// ---------- AC1：同盘免 .tar.gz 往返，复用 node 存储，写盘量下降 70% 以上 ----------
it("AC1: same-disk `orca upgrade --from-checkout` hard-links the new version's bin/node to the running node (same inode), leaves it untouched and never creates a .tar.gz", async () => {
  const res = await settled();
  expect(res.code, outputOf(res)).toBe(0);
  const [staged, src] = await Promise.all([stampFile(join(chain.newDir, "bin", "node")), stampFile(chain.srcNode)]);
  expect({ sameInode: sameInode(staged, chain.srcBefore), perm: staged.perm, source: contentOf(src), archives: chain.observer.archives, watchErrors: chain.observer.watchErrors })
    .toEqual({ sameInode: true, perm: 0o755, source: contentOf(chain.srcBefore), archives: [], watchErrors: [] });
});

it("AC1: one `--from-checkout` upgrade writes at most 30% of the old path's floor (source node size + the rest of the version dir extracted once)", async () => {
  expect((await settled()).code).toBe(0);
  const rest = (await inodeTree(chain.newDir)).filter((e) => e.kind === "file" && e.rel !== join("bin", "node")).reduce((sum, e) => sum + e.size, 0);
  const [floor, written] = [chain.srcBefore.size + rest, chain.observer.newBytes];
  expect(written, `wrote ${String(written)} bytes vs old-path floor ${String(floor)} (ratio ${(written / floor).toFixed(3)})`).toBeLessThanOrEqual(floor * 0.3);
});

const VARIES = new Set([join("bin", "node"), RELEASE_METADATA_FILENAME]);
async function describeTree(root: string): Promise<ReadonlyMap<string, string>> {
  const described = new Map<string, string>();
  for (const e of await inodeTree(root)) {
    const body = e.kind === "file" && !VARIES.has(e.rel) ? (await stampFile(join(root, e.rel))).sha256 : "";
    described.set(e.rel, `${e.kind}:${e.kind === "symlink" ? String(e.target) : (e.perm & 0o777).toString(8)}:${body}`);
  }
  return described;
}
function compareTrees(direct: ReadonlyMap<string, string>, official: ReadonlyMap<string, string>): Record<string, readonly string[]> {
  const onlyDirect = [...direct.keys()].filter((rel) => !official.has(rel));
  const onlyOfficial = [...official.keys()].filter((rel) => !direct.has(rel));
  const differ = [...direct.keys()].filter((rel) => official.has(rel) && official.get(rel) !== direct.get(rel)).map((rel) => `${rel} ${String(direct.get(rel))} != ${String(official.get(rel))}`);
  return { onlyDirect: onlyDirect.slice(0, 20), onlyOfficial: onlyOfficial.slice(0, 20), differ: differ.slice(0, 20) };
}

it("AC1: the direct-staged version dir matches the official package of the same commit (paths, types, permissions, symlinks, bytes) and carries valid checkout metadata", async () => {
  expect((await settled()).code).toBe(0);
  expect(compareTrees(await describeTree(chain.newDir), await describeTree(versionDir(OLD)))).toEqual({ onlyDirect: [], onlyOfficial: [], differ: [] });
  const [meta, official] = [metaOf(chain.newDir), metaOf(versionDir(OLD))];
  const { schemaVersion, version, tag, releaseSeq, commitSha, target, buildId } = meta;
  expect({ schemaVersion, version, tag, releaseSeq, commitSha, target, buildId })
    .toEqual({ schemaVersion: 1, version: chain.versionId, tag: chain.versionId, releaseSeq: null, commitSha: chain.sha, target: HOST_TARGET, buildId: official.buildId });
  expect(meta.nodeVersion.length).toBeGreaterThan(0);
});

// ---------- AC2：升级预检、旧版本清理、防泄露替身刷新、回退与直装版本目录兼容 ----------
it("AC2: the direct-staged dir passes precheck, switch and three-point verify; cleanup prunes the stale shared-inode 0.0.9 without harming live ones; shims bind to the new read-only snapshot", async () => {
  const res = await settled();
  expect(res.code, outputOf(res)).toBe(0);
  const receipt = parseJson(readFileSync(join(sb.installRoot, "install-receipt.json"), "utf8"), InstallReceiptSchema);
  expect({ current: currentVersion(), method: receipt.installMethod, version: receipt.version, previous: receipt.previousVersion })
    .toEqual({ current: chain.versionId, method: "checkout", version: chain.versionId, previous: OLD });
  expect(await health()).toMatchObject({ ok: true, releaseVersion: chain.versionId, buildId: metaOf(chain.newDir).buildId });
  expect((await readdir(join(sb.installRoot, "versions"))).sort()).toEqual([OLD, chain.versionId].sort());
  expect(contentOf(await stampFile(chain.srcNode))).toEqual(contentOf(chain.srcBefore));
  expect({ old: await nodeVersionOf(chain.srcNode), staged: await nodeVersionOf(join(chain.newDir, "bin", "node")) })
    .toEqual({ old: `v${process.versions.node}`, staged: `v${process.versions.node}` });
  const snap = parseJson(readFileSync(join(chain.newDir, "app", "shims", "manifest.json"), "utf8"), z.looseObject({ version: z.string() })).version;
  const releaseDir = join(sb.shimsDir, "releases", snap);
  const snapFiles = (await inodeTree(releaseDir)).filter((e) => e.kind === "file");
  expect({ files: snapFiles.length > 0, writable: snapFiles.filter((e) => (e.perm & 0o222) !== 0).map((e) => e.rel) }).toEqual({ files: true, writable: [] });
  for (const bin of ["git", "gh"]) expect({ bin, bound: readFileSync(join(sb.binDir, bin), "utf8").includes(releaseDir) }).toEqual({ bin, bound: true });
  expect(await nodeVersionOf(join(sb.shimsDir, "runtime", "node"))).toBe(`v${process.versions.node}`);
  expect(sameInode(await stampFile(chain.srcNode), await stampFile(join(chain.newDir, "bin", "node"))), "new version dir must be direct-staged (bin/node shares the previous version's storage)").toBe(true);
});

it("AC2: `orca upgrade --rollback --yes` from the direct-staged version returns current and the running service to 0.1.0 and keeps the shared bin/node intact in both version dirs", async () => {
  expect((await settled()).code).toBe(0);
  const res = await runOrca(sb, ["upgrade", "--rollback", "--yes"]);
  expect(res.code, outputOf(res)).toBe(0);
  expect({ current: currentVersion(), live: (await health()).releaseVersion }).toEqual({ current: OLD, live: OLD });
  const [src, staged] = [await stampFile(chain.srcNode), await stampFile(join(chain.newDir, "bin", "node"))];
  expect(contentOf(src)).toEqual(contentOf(chain.srcBefore));
  expect(await nodeVersionOf(chain.srcNode)).toBe(`v${process.versions.node}`);
  expect(sameInode(src, staged), "rolled-back-from version dir must still share bin/node storage with the previous version").toBe(true);
});
