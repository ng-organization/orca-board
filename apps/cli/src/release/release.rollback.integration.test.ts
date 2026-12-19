// #877 验收预写（AC2 切换与核对 + AC3 手动退回）：停旧服 → 0600 upgrade-before 备份（独立轮转）→ 替身绑自带运行时 <shimsDir>/runtime/node（新包 nodeVersion 变化时同步换运行时与摘要）→ 原子切 current 与收据
// → 拉起后核对 /health 与 GET / → Tailscale 非阻塞复查 → 清理旧版本前核对替身引用；核对失败先停新服务并等进程退出再恢复库、切回旧版、拉起旧服务；
// 以及 orca upgrade --rollback [--yes]。对实现的黑盒口径约定与 release.upgrade.integration.test.ts 文件头第 1–5 条完全相同（--archive / --manifest /
// --signature 离线来源、已装版本自带的钉死公钥、包根即版本目录且沙盒内绝对路径真执行、回环看板桩按 current 版本答 /health 与 GET /、本进程 pid 算活着）。
// 本文件额外记账：每条交给 FakeHost 的命令发出时 current 指向哪版、线上库 inode、新版进程是否还活着，据此判断「先停稳新服务再恢复库 / 切回」的先后。
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { mkdir, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { basename, isAbsolute, join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  RELEASE_PUBLIC_KEY_REPO_PATH, RELEASE_TARGETS, buildReleaseSigningPayload, formatReleaseArchiveFilename, parseJson, resolveReleaseTarget, serializeReleaseManifest,
  serializeReleaseSignatureFile,
} from "@orca-board/contract";
import { computeSnapshotDigest, encodeTarArchiveBuffer } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES, computePublicKeyFingerprintHex, createDefaultCliDeps, runOrcaCli, type CommandExecResult, type ServicePlatformAdapter } from "../index.ts";
import {
  BUILD_ID, DEFAULT_RECEIPT, ROWS, VERSION, addDeviceRow, countRows, createWorld, disposeWorlds, isStartCmd, isStopCmd, outboundUrls, readText, seedInstalledService,
  seedInstalledShims, writeText, type CliRun, type FakeHost, type Sandbox, type TailscaleFixture,
} from "../testing/setup-doctor.integration-helper.ts";

const [OLD, NEW, NEW_BUILD, NEXT_MODEL, NODE, NEXT_NODE, OK] = [VERSION, "0.10.0", "build-877-new", "gemini-helium-877-next", "26.13.1", "26.14.0", CLI_EXIT_CODES.OK] as const;
const TARGET = resolveReleaseTarget("linux", process.arch) ?? "linux-x64";
const KEY = generateKeyPairSync("ed25519");
const PEM = KEY.publicKey.export({ type: "spki", format: "pem" });
const ORCH_TABLE = readFileSync(new URL("../../../../packages/host-runtime/src/config/orchestration-tables.toml", import.meta.url), "utf8");
const [stateFile, lockFile] = [(sb: Sandbox): string => join(sb.stateDir, "upgrade-state.json"), (sb: Sandbox): string => join(sb.stateDir, "upgrade.lock")];
const outOf = (run: CliRun): string => `${run.stdout}\n${run.stderr}`;
const currentId = (sb: Sandbox): string => (existsSync(join(sb.installRoot, "current")) ? basename(readlinkSync(join(sb.installRoot, "current"))) : "none");
const upgradeBackups = (sb: Sandbox): readonly string[] => (existsSync(sb.backupsDir) ? readdirSync(sb.backupsDir).filter((n) => /^upgrade-before-.+\.sqlite$/u.test(n)).sort() : []);
const hostPid = (host: FakeHost): number => { const pid: unknown = Reflect.get(host, "pid"); return typeof pid === "number" ? pid : 0; };
const metadata = (version: string, releaseSeq: number, buildId: string, nodeVersion: string = NODE): Record<string, unknown> => ({ schemaVersion: 1, version, releaseSeq, tag: `v${version}`, commitSha: "b".repeat(40), target: TARGET, nodeVersion, builtAt: "2026-12-19T00:00:00.000Z", buildId });
const noWal = (db: string): boolean => !existsSync(`${db}-wal`) && !existsSync(`${db}-shm`);
const shimNodeOf = (sb: Sandbox): string => join(sb.shimsDir, "runtime", "node");
/** <shimsDir>/runtime/node 是否为独立可执行的普通文件（非软链），且字节与 from（新版 bin/node）一致。 */
const runtimeState = (sb: Sandbox, from: string): Record<string, boolean> => {
  const info = existsSync(shimNodeOf(sb)) ? lstatSync(shimNodeOf(sb)) : null;
  return { file: info?.isFile() === true, exec: ((info?.mode ?? 0) & 0o111) !== 0, same: info !== null && readFileSync(shimNodeOf(sb)).equals(readFileSync(from)) };
};

/** 版本目录（也是包根目录）里的文件：[相对路径, 内容, 权限]。 */
function versionFiles(version: string, seq: number, buildId: string, table: string, node: string = NODE): readonly (readonly [string, string, number])[] {
  const tag = version.replaceAll(".", "");
  return [
    ["bin/node", `#!/bin/sh\necho v${node}\n`, 0o755], ["bin/orca", `#!/bin/sh\necho ${version}\n`, 0o755], ["bin/gitleaks", "#!/bin/sh\necho 8.30.1\n", 0o755],
    ["app/apps/server/src/index.ts", "export {};\n", 0o644], ["app/apps/cli/src/bin.ts", "export {};\n", 0o644], [`app/${RELEASE_PUBLIC_KEY_REPO_PATH}`, PEM, 0o644],
    ["app/apps/board/dist/index.html", `<!doctype html>\n<script type="module" src="/assets/main-${tag}.js"></script>\n`, 0o644], [`app/apps/board/dist/assets/main-${tag}.js`, `console.log("${tag}");\n`, 0o644],
    ["app/packages/host-runtime/src/config/orchestration-tables.toml", table, 0o644],
    ...["check-git-push.mjs", "check-outbound-github.mjs", "owner-quote.mjs"].map((f) => [`app/shims/${f}`, "export {};\n", 0o644] as const),
    ["app/shims/manifest.json", `${JSON.stringify({ version: `snap-${tag}`, sourceCommit: null, nodeVersion: node })}\n`, 0o644], ["app/shims/git-push-hooks/pre-push", "#!/bin/sh\nexit 0\n", 0o755],
    ["release-metadata.json", `${JSON.stringify(metadata(version, seq, buildId, node), null, 2)}\n`, 0o644],
  ];
}

/** 打一份签好名的 0.10.0（releaseSeq 10，默认编排表把 gemini-helium-high 换成 NEXT_MODEL，Node 版本默认不变）离线包，返回 `--archive … --manifest … --signature …`。 */
async function buildRelease(sb: Sandbox, node: string = NODE): Promise<readonly string[]> {
  const dir = join(sb.root, "download");
  const files = versionFiles(NEW, 10, NEW_BUILD, ORCH_TABLE.replaceAll("gemini-helium-high", NEXT_MODEL), node);
  const tar = gzipSync(encodeTarArchiveBuffer(files.map(([path, text, mode]) => ({ path, kind: "file" as const, content: Buffer.from(text), mode }))));
  const [archive, manifest, signature] = [join(dir, formatReleaseArchiveFilename(NEW, TARGET)), join(dir, "release-manifest.json"), join(dir, "release-manifest.sig.json")];
  const sha256 = createHash("sha256").update(tar).digest("hex");
  const manifestText = serializeReleaseManifest({
    schemaVersion: 1, version: NEW, releaseSeq: 10, tag: `v${NEW}`, commitSha: "b".repeat(40), publishedAt: "2026-12-19T00:00:00.000Z", nodeVersion: node,
    artifacts: RELEASE_TARGETS.map((target) => ({ target, filename: formatReleaseArchiveFilename(NEW, target), sha256, sizeBytes: tar.length, nodeVersion: node })),
  });
  const signatureBase64 = sign(null, Buffer.from(buildReleaseSigningPayload(manifestText), "utf8"), KEY.privateKey).toString("base64");
  await mkdir(dir, { recursive: true }).then(() => writeFile(archive, tar)).then(() => writeText(manifest, manifestText));
  await writeText(signature, serializeReleaseSignatureFile({ schemaVersion: 1, algorithm: "ed25519", keyFingerprint: computePublicKeyFingerprintHex(KEY.publicKey), manifestSha256: createHash("sha256").update(manifestText, "utf8").digest("hex"), signatureBase64, signedAt: "2026-12-19T00:01:00.000Z" }));
  return ["--archive", archive, "--manifest", manifest, "--signature", signature];
}

function runDirect(sb: Sandbox, bin: string, args: readonly string[], timeoutMs: number): Promise<CommandExecResult> {
  return new Promise((done) => execFile(bin, [...args], { env: sb.env, timeout: Math.min(timeoutMs > 0 ? timeoutMs : 4_000, 4_000) }, (err, stdout, stderr) => {
    const code = err?.code;
    done({ exitCode: err === null ? 0 : typeof code === "number" ? code : typeof code === "string" ? null : 1, stdout, stderr, timedOut: err?.killed === true, spawnErrorCode: typeof code === "string" ? code : null });
  }));
}

const MetaSchema = z.looseObject({ version: z.string(), releaseSeq: z.number().nullable().optional(), buildId: z.string().optional() });
interface Running { readonly id: string; readonly buildId: string; readonly version: string; readonly seq: number | null }
interface LogEntry { readonly cmd: string; readonly current: string; readonly ino: number; readonly newAlive: boolean }
interface Faults { readonly badBuild?: boolean; readonly staleIndex?: boolean; readonly failStopAfterNew?: boolean }
const STOP_DENIED: CommandExecResult = { exitCode: 1, stdout: "", stderr: "Failed to stop unit: Access denied", timedOut: false, spawnErrorCode: null };

/** 回环看板桩（可注入「新版 buildId 不符」「新版仍发旧首页」「新版停不下来」三种故障）+ 命令记账。 */
class Board {
  running: Running = { id: OLD, buildId: BUILD_ID, version: OLD, seq: 9 };
  readonly log: LogEntry[] = []; readonly hits: string[] = [];
  newStarted = false; logAtNewStart = 0; hitsAtNewStart = 0; inoAtNewStart = 0; stateAtNewStart = false;
  stopBackups: readonly string[] | null = null; startBackups: readonly string[] = [];
  onNewStart = (): void => undefined;
  private server: Server | null = null; private readonly sb: Sandbox; private readonly host: FakeHost; private readonly faults: Faults;
  constructor(sb: Sandbox, host: FakeHost, faults: Faults) { [this.sb, this.host, this.faults] = [sb, host, faults]; }
  onStart(): void {
    const id = currentId(this.sb);
    const meta = parseJson(readFileSync(join(this.sb.installRoot, "versions", id, "release-metadata.json"), "utf8"), MetaSchema);
    this.running = { id, buildId: meta.buildId ?? "", version: meta.version, seq: meta.releaseSeq ?? null };
    if (id !== NEW) return;
    if (!this.newStarted) [this.newStarted, this.logAtNewStart, this.hitsAtNewStart, this.startBackups, this.stateAtNewStart] = [true, this.log.length, this.hits.length, upgradeBackups(this.sb), existsSync(stateFile(this.sb))];
    this.onNewStart();
    this.inoAtNewStart = statSync(this.sb.dbFile).ino;
  }
  async exec(bin: string, args: readonly string[], timeoutMs: number, opts?: Parameters<ServicePlatformAdapter["runCommand"]>[3]): Promise<CommandExecResult> {
    const cmd = `${basename(bin)} ${args.join(" ")}`;
    if (isStopCmd(cmd)) this.stopBackups ??= upgradeBackups(this.sb);
    if (this.faults.failStopAfterNew === true && this.newStarted && isStopCmd(cmd)) return STOP_DENIED;
    if (isAbsolute(bin) && bin.startsWith(`${this.sb.root}/`)) return runDirect(this.sb, bin, args, timeoutMs);
    const entry = { cmd, current: currentId(this.sb), ino: existsSync(this.sb.dbFile) ? statSync(this.sb.dbFile).ino : 0 };
    const result = await this.host.adapter.runCommand(bin, args, timeoutMs, opts);
    this.log.push({ ...entry, newAlive: this.host.commands.at(-1)?.newPidAlive === true });
    return result;
  }
  async listen(): Promise<number> {
    const server = createServer((req, reply) => { this.hits.push(req.url ?? ""); if (this.host.up) this.answer(req.url ?? "/", reply); else req.socket.destroy(); });
    await new Promise<void>((done) => { this.server = server.listen(0, "127.0.0.1", () => { done(); }); });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("board stub address");
    return address.port;
  }
  async close(): Promise<void> {
    const server = this.server;
    if (server !== null) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => { done(); }); });
  }
  private answer(url: string, reply: ServerResponse): void {
    const r = this.running;
    if (url === "/health") {
      const buildId = this.faults.badBuild === true && r.id === NEW ? "build-877-stale" : r.buildId;
      reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, shuttingDown: false, pid: hostPid(this.host), startedAt: "2026-12-19T00:00:00.000Z", contractVersion: "verify-877", buildId, releaseVersion: r.version, releaseSeq: r.seq }));
      return;
    }
    const rel = url === "/" ? "index.html" : (url.split("?")[0] ?? "").replace(/^\/+/u, "");
    const file = join(this.sb.installRoot, "versions", this.faults.staleIndex === true && r.id === NEW ? OLD : r.id, "app", "apps", "board", "dist", rel);
    if (rel.includes("..") || !existsSync(file)) reply.writeHead(404).end();
    else reply.writeHead(200, { "content-type": rel.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript" }).end(readFileSync(file));
  }
}

interface UpOptions extends Faults { readonly stopPolls?: number; readonly tailscale?: TailscaleFixture; readonly shimNode?: (sb: Sandbox) => string }
interface World { readonly sb: Sandbox; readonly host: FakeHost; readonly board: Board }
const boards: Board[] = [];
afterEach(async () => { for (const b of boards.splice(0)) await b.close(); await disposeWorlds(); });

/** 已托管安装的 0.9.0（带钉死公钥、buildId、看板 dist、默认编排表）+ 跑着的托管常驻服务 + 替身（默认绑可执行桩 <shimsDir>/runtime/node）+ 看板桩。 */
async function world(o: UpOptions = {}): Promise<World> {
  const hook = { start: (): void => undefined };
  const { sb, host } = await createWorld({ running: true, stopPolls: o.stopPolls ?? 0, tailscale: o.tailscale ?? { https: false }, onStartNew: () => { hook.start(); } });
  const board = new Board(sb, host, o);
  boards.push(board);
  hook.start = () => { board.onStart(); };
  sb.env["ORCA_PORT"] = String(await board.listen());
  for (const [rel, text, mode] of versionFiles(OLD, 9, BUILD_ID, ORCH_TABLE)) await writeText(join(sb.versionDir, rel), text, mode);
  await seedInstalledService(sb).then(() => writeText(shimNodeOf(sb), `#!/bin/sh\necho v${NODE}\n`, 0o755)).then(() => seedInstalledShims(sb, o.shimNode?.(sb) ?? shimNodeOf(sb)));
  return { sb, host, board };
}

async function runUp(w: World, argv: readonly string[], extraEnv: Readonly<Record<string, string>> = {}): Promise<CliRun> {
  const [out, base] = [{ stdout: "", stderr: "" }, w.host.adapter];
  const serviceAdapter: ServicePlatformAdapter = { ...base, runCommand: (bin, args, t, opts) => w.board.exec(bin, args, t, opts), isProcessAlive: async (pid) => pid === process.pid || (await base.isProcessAlive?.(pid)) === true };
  const deps = createDefaultCliDeps({
    env: { ...w.sb.env, ...extraEnv }, homeDir: w.sb.home, realHomeDir: w.sb.home, cwd: w.sb.root, writeStdout: (t) => { out.stdout += t; }, writeStderr: (t) => { out.stderr += t; },
    serviceAdapter, runTailscaleCommand: w.host.tailscaleRunner, fetchImpl: (request) => globalThis.fetch(request),
  });
  return { exitCode: await runOrcaCli(argv, deps), ...out };
}

async function upgraded(o: UpOptions = {}): Promise<World> {
  const w = await world(o);
  const run = await runUp(w, ["upgrade", ...(await buildRelease(w.sb)), "--yes"]);
  expect(run.exitCode, outOf(run)).toBe(OK);
  return w;
}

async function seedBackups(sb: Sandbox): Promise<readonly string[]> {
  const upgradeNames = ["0.5.0", "0.6.0", "0.7.0", "0.8.0"].map((v, i) => `upgrade-before-${v}-2026-12-0${String(i + 1)}T00-00-00-000Z.sqlite`);
  const migrationNames = [13, 14, 15, 16].map((v, i) => `migration-v${String(v)}-2026-12-0${String(i + 1)}T00-00-00-000Z.sqlite`);
  for (const [i, name] of [...upgradeNames, ...migrationNames].entries()) {
    const at = new Date(Date.UTC(2026, 11, 1 + (i % 4)));
    await writeText(join(sb.backupsDir, name), "backup\n", 0o600).then(() => utimes(join(sb.backupsDir, name), at, at));
  }
  return upgradeNames;
}
const ReceiptSchema = z.looseObject({ version: z.string(), releaseSeq: z.number().nullable(), buildId: z.string(), previousVersion: z.string().optional(), previousBackupPath: z.string().optional() });

// ---------- AC2：切换与三项核对 ----------
it("AC2: 正常升级：停旧服后才写 0600 的 upgrade-before 备份（独立留最近 3 份、不动 migration-v*），替身绑 <shimsDir>/runtime/node（不借 versions/ 与 current/bin/node，运行时为独立可执行文件），原子切 current 并更新收据，拉起后核对 /health 与 GET /，列出默认编排表变化的模型；Tailscale 复查不通只报指引不退回", async () => {
  const w = await world({ tailscale: { https: true, serveFails: true } });
  const { sb, board, host } = w;
  const seeded = await seedBackups(sb);
  const run = await runUp(w, ["upgrade", ...(await buildRelease(sb)), "--yes"]);
  const out = outOf(run);
  expect(run.exitCode, out).toBe(OK);
  const names = upgradeBackups(sb);
  const fresh = names.filter((n) => !seeded.includes(n));
  const freshPath = join(sb.backupsDir, fresh[0] ?? "missing");
  expect({ fresh: fresh.length, from: fresh[0]?.includes(OLD), kept: names.filter((n) => seeded.includes(n)), migration: (await readdir(sb.backupsDir)).filter((n) => n.startsWith("migration-v")).length })
    .toEqual({ fresh: 1, from: true, kept: seeded.slice(2), migration: 4 });
  expect({ mode: (await stat(freshPath)).mode & 0o777, rows: countRows(freshPath), atStop: board.stopBackups, atStart: board.startBackups.includes(fresh[0] ?? "?"), state: board.stateAtNewStart })
    .toEqual({ mode: 0o600, rows: ROWS, atStop: seeded, atStart: true, state: true });
  const hitsAfter = board.hits.slice(board.hitsAtNewStart);
  expect({ current: currentId(sb), versions: (await readdir(join(sb.installRoot, "versions"))).sort(), running: board.running.id, up: host.up, probed: ["/health", "/"].filter((p) => !hitsAfter.includes(p)) })
    .toEqual({ current: NEW, versions: [NEW, OLD].sort(), running: NEW, up: true, probed: [] });
  expect(parseJson(await readText(sb.receiptFile), ReceiptSchema)).toMatchObject({ version: NEW, releaseSeq: 10, buildId: NEW_BUILD, previousVersion: OLD, previousBackupPath: freshPath });
  for (const shim of ["git", "gh"]) {
    const text = await readText(join(sb.binDir, shim));
    expect({ shim, node: text.includes(`'${shimNodeOf(sb)}'`), current: text.includes(sb.currentNode), versions: text.includes(`${sb.installRoot}/versions/`) }, text).toEqual({ shim, node: true, current: false, versions: false });
  }
  expect(runtimeState(sb, join(sb.installRoot, "versions", NEW, "bin", "node"))).toEqual({ file: true, exec: true, same: true });
  expect({ state: existsSync(stateFile(sb)), lock: existsSync(lockFile(sb)), model: out.includes(NEXT_MODEL), tailscale: /tailscale/iu.test(out), stopAfterNew: board.log.slice(board.logAtNewStart + 1).some((e) => isStopCmd(e.cmd)), outbound: outboundUrls.filter((u) => !u.includes(".ts.net")) })
    .toEqual({ state: false, lock: false, model: true, tailscale: true, stopAfterNew: false, outbound: [] });
});

const ShimManifestSchema = z.looseObject({ nodeVersion: z.string().optional() });
it("AC2: 新包 nodeVersion 变化（26.13.1 → 26.14.0）时升级同步把 <shimsDir>/runtime/node 换成新包 bin/node，替身快照 manifest.json 记入新 nodeVersion，ORCA_BOARD_SHIM_DIGEST 与已装快照摘要一致", async () => {
  const w = await world();
  const run = await runUp(w, ["upgrade", ...(await buildRelease(w.sb, NEXT_NODE)), "--yes"]);
  expect(run.exitCode, outOf(run)).toBe(OK);
  expect(runtimeState(w.sb, join(w.sb.installRoot, "versions", NEW, "bin", "node"))).toEqual({ file: true, exec: true, same: true });
  for (const shim of ["git", "gh"]) {
    const text = await readText(join(w.sb.binDir, shim));
    const snap = /^exec\s+'[^']+'\s+'([^']+)\/[^/']+\.mjs'/mu.exec(text)?.[1] ?? join(w.sb.root, "no-snapshot");
    const [digest, manifest] = [await computeSnapshotDigest(snap), existsSync(join(snap, "manifest.json")) ? parseJson(readFileSync(join(snap, "manifest.json"), "utf8"), ShimManifestSchema) : null];
    expect({ shim, node: text.includes(`'${shimNodeOf(w.sb)}'`), nodeVersion: manifest?.nodeVersion?.replace(/^v/u, ""), digest: /ORCA_BOARD_SHIM_DIGEST='([0-9a-f]{64})'/u.exec(text)?.[1] }, text)
      .toEqual({ shim, node: true, nodeVersion: NEXT_NODE, digest: digest.ok ? digest.digest : "invalid-snapshot" });
  }
});

it("AC2: 清理更早旧版本目录前核对替身引用：替身仍指向 versions/0.8.0 时绝不让它悬空（跳过删除并告警，或先把替身刷到 <shimsDir>/runtime/node），也绝不改绑 current/bin/node", async () => {
  const w = await world({ shimNode: (sb) => join(sb.installRoot, "versions", "0.8.0", "bin", "node") });
  const old = join(w.sb.installRoot, "versions", "0.8.0");
  await writeText(join(old, "bin", "node"), "#!/bin/sh\necho v26.13.1\n", 0o755).then(() => writeText(join(old, "release-metadata.json"), `${JSON.stringify(metadata("0.8.0", 8, "build-877-080"))}\n`));
  const run = await runUp(w, ["upgrade", ...(await buildRelease(w.sb)), "--yes"]);
  expect(run.exitCode, outOf(run)).toBe(OK);
  const texts = await Promise.all(["git", "gh"].map((s) => readText(join(w.sb.binDir, s))));
  const refs = texts.flatMap((t) => [...t.matchAll(/\/versions\/([^/'"\s]+)\//gu)].map((m) => m[1] ?? ""));
  expect({ current: currentId(w.sb), dangling: refs.filter((id) => !existsSync(join(w.sb.installRoot, "versions", id))), warned: !refs.includes("0.8.0") || outOf(run).includes("0.8.0"), borrowed: texts.some((t) => t.includes(w.sb.currentNode)) })
    .toEqual({ current: NEW, dangling: [], warned: true, borrowed: false });
});

// ---------- AC2：先停服再自动退回 ----------
it.each([
  { label: "/health.buildId 与新版不符", faults: { badBuild: true } },
  { label: "GET / 首页主 JS 入口仍是旧版", faults: { staleIndex: true } },
])("AC2: 拉起后核对失败（$label）时先停新服务并等进程真正退出，再恢复升级前备份库、切回旧 current、拉起旧服务并核对健康", async ({ faults }) => {
  const w = await world({ ...faults, stopPolls: 3 });
  w.board.onNewStart = () => { addDeviceRow(w.sb.dbFile); };
  const run = await runUp(w, ["upgrade", ...(await buildRelease(w.sb)), "--yes"]);
  expect(run.exitCode).not.toBe(OK);
  const after = w.board.log.slice(w.board.logAtNewStart + 1);
  const boundary = after.find((e) => e.current === OLD || e.ino !== w.board.inoAtNewStart);
  expect({ started: w.board.newStarted, stoppedNew: after.some((e) => isStopCmd(e.cmd)), newAliveAtRestore: boundary?.newAlive, restartedOld: after.some((e) => isStartCmd(e.cmd) && e.current === OLD) })
    .toEqual({ started: true, stoppedNew: true, newAliveAtRestore: false, restartedOld: true });
  expect({ current: currentId(w.sb), rows: countRows(w.sb.dbFile), noWal: noWal(w.sb.dbFile), running: w.board.running.id, up: w.host.up, state: existsSync(stateFile(w.sb)) })
    .toEqual({ current: OLD, rows: ROWS, noWal: true, running: OLD, up: true, state: false });
  expect(parseJson(await readText(w.sb.receiptFile), ReceiptSchema)).toMatchObject({ version: OLD, releaseSeq: DEFAULT_RECEIPT.releaseSeq, buildId: BUILD_ID });
});

it("AC2: 自动退回时新服务停不下来（停服命令被拒）就报错中止：绝不覆盖库，保留 upgrade-state.json 供手动处理", async () => {
  const w = await world({ badBuild: true, failStopAfterNew: true });
  w.board.onNewStart = () => { addDeviceRow(w.sb.dbFile); };
  const run = await runUp(w, ["upgrade", ...(await buildRelease(w.sb)), "--yes"]);
  expect({ ok: run.exitCode === OK, started: w.board.newStarted, rows: countRows(w.sb.dbFile).devices, state: existsSync(stateFile(w.sb)) }).toEqual({ ok: false, started: true, rows: ROWS.devices + 1, state: true });
});

// ---------- AC3：手动 orca upgrade --rollback ----------
it.each([
  { lang: "en", warn: /lost|discard/iu, pair: /pair|device/iu },
  { lang: "zh-CN", warn: /丢/u, pair: /配对|设备/u },
])("AC3: 非交互的 orca upgrade --rollback（$lang）缺 --yes 时打印固定警告（新配对与已查看标记会丢、现库另存 pre-rollback）并拒跑", async ({ lang, warn, pair }) => {
  const w = await upgraded();
  const mark = w.host.commands.length;
  const run = await runUp(w, ["upgrade", "--rollback"], { ORCA_LANG: lang });
  const out = outOf(run);
  expect({ ok: run.exitCode === OK, warn: warn.test(out), pair: pair.test(out), pre: out.includes("pre-rollback"), yes: out.includes("--yes"), switched: w.host.commands.slice(mark).filter((c) => isStopCmd(c.cmd) || isStartCmd(c.cmd)).length, current: currentId(w.sb) })
    .toEqual({ ok: false, warn: true, pair: true, pre: true, yes: true, switched: 0, current: NEW });
});

it("AC3: orca upgrade --rollback --yes 先停服并等进程退出，把现库 0600 另存为 backups/pre-rollback-*.sqlite，再恢复 previousBackupPath、切回 previousVersion 并拉起核对健康", async () => {
  const w = await upgraded({ stopPolls: 2 });
  addDeviceRow(w.sb.dbFile);
  const [mark, ino] = [w.board.log.length, statSync(w.sb.dbFile).ino];
  const run = await runUp(w, ["upgrade", "--rollback", "--yes"]);
  expect(run.exitCode, outOf(run)).toBe(OK);
  const after = w.board.log.slice(mark);
  const pre = (await readdir(w.sb.backupsDir)).filter((n) => /^pre-rollback-.+\.sqlite$/u.test(n)).map((n) => join(w.sb.backupsDir, n));
  expect({ stopped: after.some((e) => isStopCmd(e.cmd)), aliveAtRestore: after.find((e) => e.current === OLD || e.ino !== ino)?.newAlive, pre: pre.length, current: currentId(w.sb), rows: countRows(w.sb.dbFile), noWal: noWal(w.sb.dbFile), running: w.board.running.id, up: w.host.up })
    .toEqual({ stopped: true, aliveAtRestore: false, pre: 1, current: OLD, rows: ROWS, noWal: true, running: OLD, up: true });
  expect({ mode: (await stat(pre[0] ?? "")).mode & 0o777, rows: countRows(pre[0] ?? ""), warned: outOf(run).includes("pre-rollback") }).toEqual({ mode: 0o600, rows: { ...ROWS, devices: ROWS.devices + 1 }, warned: true });
  expect(parseJson(await readText(w.sb.receiptFile), ReceiptSchema)).toMatchObject({ version: OLD, releaseSeq: DEFAULT_RECEIPT.releaseSeq, buildId: BUILD_ID });
});
