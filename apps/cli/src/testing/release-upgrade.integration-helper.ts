// 升级 / 退回测试（release.upgrade、release.rollback）共用的脚手架：版本目录文件清单、签好名的假离线包、回环看板桩、已装好旧版的沙盒，以及跑 CLI 的入口。
// 沙盒、假常驻服务平台、Tailscale 替身都来自 setup-doctor.integration-helper.ts；每条测试各有自己的沙盒、看板桩和库，只有签好名的包按参数缓存（只读，用时写进各自沙盒）。
//
// 对实现只做这几条黑盒口径约定（其余一概不锁）：
// 1. 正式版离线来源走 ADR 0028 第 97 行 `orca upgrade --archive <tar.gz> --manifest <release-manifest.json> --signature <release-manifest.sig.json>`，不联网；
//    非交互确认一律 `--yes`。包 target 取 resolveReleaseTarget(serviceAdapter.platform, process.arch)（假平台 linux，同 setup-adopt-checkout）。
// 2. 验签公钥只认当前已装版本自带的钉死公钥 `<install_root>/current/app/<RELEASE_PUBLIC_KEY_REPO_PATH>`（staging 打包放入；从已装版本运行时即
//    PINNED_RELEASE_PUBLIC_KEY_PATH）。任何环境变量或参数都不能换公钥、跳过验签或放行降级；新包里自带的公钥不能当信任根。
// 3. 包根目录即版本目录：bin/node、bin/orca（sh 假程序，--version 能答）、app/…（看板 dist、默认编排表、替身快照）、release-metadata.json（带 buildId）。
//    经 serviceAdapter.runCommand 执行沙盒内绝对路径（如 staging 的 bin/node）时测试包装会真去执行；systemctl / launchctl / kill 照旧交给 FakeHost。
// 4. 本进程 pid 在 isProcessAlive 与 kill -0 下都算活着，99999999 算已死。测试自起回环看板桩（端口写进 ORCA_PORT）：/health 按「最近一次拉起时 current
//    指向的版本」答 pid（FakeHost 当前 pid）、buildId、releaseVersion、releaseSeq；GET / 与 /assets/* 原样返回该版本 app/apps/board/dist；停服时断连。
// 5. 锁 `<stateDir>/upgrade.lock` 为 JSON `{ "pid": <number>, "startedAt": <ISO> }`（可多字段）；残局 `<stateDir>/upgrade-state.json` 结构由实现定，
//    测试只原样回放实现自己在「拉起新服务那一刻」写出的内容来模拟 SIGKILL。
// 6. --from-checkout 用沙盒里真实 git 建的本地仓库（refs/remotes/origin/main 指向某提交）；只验拒收路径，不要求测试里真打包。外部托管判定同 doctor：
//    detectExternalPackageManager（收据 / 安装根 / 启动器 / serviceAdapter.execPath 任一命中即拒）。
// 7. 预检第 3 项：线上库 user_version 高于新版支持版本（测试用 999）时副本试迁移必须判失败，线上库字节不变、不生 -wal / -shm。
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { basename, isAbsolute, join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  RELEASE_PUBLIC_KEY_REPO_PATH, RELEASE_TARGETS, buildReleaseSigningPayload, formatReleaseArchiveFilename, parseJson, resolveReleaseTarget, serializeReleaseManifest,
  serializeReleaseSignatureFile,
} from "@orca-board/contract";
import { encodeTarArchiveBuffer } from "@orca-board/host-runtime";
import { z } from "zod";
import { computePublicKeyFingerprintHex, createDefaultCliDeps, runOrcaCli, type CommandExecResult, type ServicePlatformAdapter } from "../index.ts";
import {
  BUILD_ID, DEFAULT_RECEIPT, VERSION, createWorld, disposeWorlds, isStopCmd, seedInstalledService, seedInstalledShims, writeText, type CliRun, type FakeHost, type Sandbox,
  type TailscaleFixture,
} from "./setup-doctor.integration-helper.ts";

export const OLD = VERSION;
export const NEW = "0.10.0";
export const NEW_BUILD = "build-877-new";
export const NODE = "26.13.1";
export const TARGET = resolveReleaseTarget("linux", process.arch) ?? "linux-x64";
/** pinned 是已装版本钉死的那把；other 是另一把，拿它签的包必须被拒。 */
const KEYS = { pinned: generateKeyPairSync("ed25519"), other: generateKeyPairSync("ed25519") };
type Signer = keyof typeof KEYS;
export const pemOf = (signer: Signer): string => KEYS[signer].publicKey.export({ type: "spki", format: "pem" });
const ORCH_TABLE = readFileSync(new URL("../../../../packages/host-runtime/src/config/orchestration-tables.toml", import.meta.url), "utf8");

export const stateFile = (sb: Sandbox): string => join(sb.stateDir, "upgrade-state.json");
export const lockFile = (sb: Sandbox): string => join(sb.stateDir, "upgrade.lock");
export const shimNodeOf = (sb: Sandbox): string => join(sb.shimsDir, "runtime", "node");
export const outOf = (run: CliRun): string => `${run.stdout}\n${run.stderr}`;
export const currentId = (sb: Sandbox): string => (existsSync(join(sb.installRoot, "current")) ? basename(readlinkSync(join(sb.installRoot, "current"))) : "none");
const backupNames = (sb: Sandbox, name: RegExp): readonly string[] => (existsSync(sb.backupsDir) ? readdirSync(sb.backupsDir).filter((n) => name.test(n)).sort() : []);
export const upgradeBackups = (sb: Sandbox): readonly string[] => backupNames(sb, /^upgrade-before-.+\.sqlite$/u);
export const preRollbackBackups = (sb: Sandbox): readonly string[] => backupNames(sb, /^pre-rollback-.+\.sqlite$/u).map((n) => join(sb.backupsDir, n));
const hostPid = (host: FakeHost): number => { const pid: unknown = Reflect.get(host, "pid"); return typeof pid === "number" ? pid : 0; };
export const metadata = (version: string, releaseSeq: number, buildId: string, nodeVersion: string = NODE): Record<string, unknown> => ({ schemaVersion: 1, version, releaseSeq, tag: `v${version}`, commitSha: "b".repeat(40), target: TARGET, nodeVersion, builtAt: "2026-12-19T00:00:00.000Z", buildId });

/** nodeVersion 不给就用 NODE，且替身快照 manifest.json 里不写这一项（给了才写）；nextModel 把默认编排表的 gemini-helium-high 换成它；brokenNode 让 bin/node、bin/orca 跑不起来。 */
interface TreeOptions { readonly nodeVersion?: string; readonly nextModel?: string; readonly brokenNode?: boolean }
/** 版本目录（也是包根目录）里的文件：[相对路径, 内容, 权限]。 */
function versionFiles(version: string, seq: number, buildId: string, signer: Signer, o: TreeOptions): readonly (readonly [string, string, number])[] {
  const prog = (answer: string): readonly [string, number] => (o.brokenNode === true ? ["#!/bin/sh\nexit 1\n", 0o644] : [`#!/bin/sh\necho ${answer}\n`, 0o755]);
  const [tag, node] = [version.replaceAll(".", ""), o.nodeVersion ?? NODE];
  const shimManifest = { version: `snap-${tag}`, sourceCommit: null, ...(o.nodeVersion !== undefined ? { nodeVersion: o.nodeVersion } : {}) };
  return [
    ["bin/node", ...prog(`v${node}`)], ["bin/orca", ...prog(version)], ["bin/gitleaks", "#!/bin/sh\necho 8.30.1\n", 0o755],
    ["app/apps/server/src/index.ts", "export {};\n", 0o644], ["app/apps/cli/src/bin.ts", "export {};\n", 0o644], [`app/${RELEASE_PUBLIC_KEY_REPO_PATH}`, pemOf(signer), 0o644],
    ["app/apps/board/dist/index.html", `<!doctype html>\n<script type="module" src="/assets/main-${tag}.js"></script>\n`, 0o644], [`app/apps/board/dist/assets/main-${tag}.js`, `console.log("${tag}");\n`, 0o644],
    ["app/packages/host-runtime/src/config/orchestration-tables.toml", o.nextModel === undefined ? ORCH_TABLE : ORCH_TABLE.replaceAll("gemini-helium-high", o.nextModel), 0o644],
    ...["check-git-push.mjs", "check-outbound-github.mjs", "owner-quote.mjs"].map((f) => [`app/shims/${f}`, "export {};\n", 0o644] as const),
    ["app/shims/manifest.json", `${JSON.stringify(shimManifest)}\n`, 0o644], ["app/shims/git-push-hooks/pre-push", "#!/bin/sh\nexit 0\n", 0o755],
    ["release-metadata.json", `${JSON.stringify(metadata(version, seq, buildId, node), null, 2)}\n`, 0o644],
  ];
}

/** 默认是钉死的那把钥匙签的 0.10.0（releaseSeq 10）；signer 换钥匙（包里也带那把的公钥），tamper 在签名之后改掉包体最后一个字节。 */
interface ReleaseOptions extends TreeOptions { readonly version?: string; readonly seq?: number; readonly signer?: Signer; readonly tamper?: boolean }
interface SignedRelease { readonly archiveName: string; readonly tar: Buffer; readonly manifest: string; readonly signature: string }

function signRelease(o: ReleaseOptions): SignedRelease {
  const [version, seq, signer, nodeVersion] = [o.version ?? NEW, o.seq ?? 10, o.signer ?? "pinned", o.nodeVersion ?? NODE];
  const tar = gzipSync(encodeTarArchiveBuffer(versionFiles(version, seq, NEW_BUILD, signer, o).map(([path, text, mode]) => ({ path, kind: "file" as const, content: Buffer.from(text), mode }))));
  const sha256 = createHash("sha256").update(tar).digest("hex");
  const manifest = serializeReleaseManifest({
    schemaVersion: 1, version, releaseSeq: seq, tag: `v${version}`, commitSha: "b".repeat(40), publishedAt: "2026-12-19T00:00:00.000Z", nodeVersion,
    artifacts: RELEASE_TARGETS.map((target) => ({ target, filename: formatReleaseArchiveFilename(version, target), sha256, sizeBytes: tar.length, nodeVersion })),
  });
  const signature = serializeReleaseSignatureFile({
    schemaVersion: 1, algorithm: "ed25519", keyFingerprint: computePublicKeyFingerprintHex(KEYS[signer].publicKey), manifestSha256: createHash("sha256").update(manifest, "utf8").digest("hex"),
    signatureBase64: sign(null, Buffer.from(buildReleaseSigningPayload(manifest), "utf8"), KEYS[signer].privateKey).toString("base64"), signedAt: "2026-12-19T00:01:00.000Z",
  });
  const body = o.tamper === true ? Buffer.concat([tar.subarray(0, -1), Buffer.from([(tar.at(-1) ?? 0) ^ 0xff])]) : tar;
  return { archiveName: formatReleaseArchiveFilename(version, TARGET), tar: body, manifest, signature };
}

const signedReleases = new Map<string, SignedRelease>();
/** 把签好名的离线包写进这个沙盒，返回 `--archive … --manifest … --signature …`；同样参数的包一个测试文件里只造一次。 */
async function buildRelease(sb: Sandbox, o: ReleaseOptions = {}): Promise<readonly string[]> {
  const key = JSON.stringify(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  const release = signedReleases.get(key) ?? signRelease(o);
  signedReleases.set(key, release);
  const dir = await mkdtemp(join(sb.root, "download-"));
  const [archive, manifest, signature] = [join(dir, release.archiveName), join(dir, "release-manifest.json"), join(dir, "release-manifest.sig.json")];
  await writeFile(archive, release.tar).then(() => writeText(manifest, release.manifest)).then(() => writeText(signature, release.signature));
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
/** badBuild：新版 /health 报的 buildId 不符；staleIndex：新版仍发旧首页；failStopAfterNew：新版拉起后停服命令被拒；failStop：停服命令被拒（也可在 upgraded() 后直接置 w.board.failStop = true）。 */
interface Faults { readonly badBuild?: boolean; readonly staleIndex?: boolean; readonly failStopAfterNew?: boolean; readonly failStop?: boolean }
const STOP_DENIED: CommandExecResult = { exitCode: 1, stdout: "", stderr: "Failed to stop unit: Access denied", timedOut: false, spawnErrorCode: null };

/**
 * 回环看板桩（故障见 Faults）+ 命令记账：每条交给 FakeHost 的命令发出时 current 指向哪版、线上库 inode、新版进程是否还活着，据此判断「先停稳新服务再恢复库 / 切回」的先后；
 * 首次拉起新版那一刻另记下实现写出的 upgrade-state.json（startState：null 是没拉起过，空串是拉起了但没写）与已有的升级备份。
 */
class Board {
  running: Running = { id: OLD, buildId: BUILD_ID, version: OLD, seq: 9 };
  readonly log: LogEntry[] = []; readonly hits: string[] = [];
  newStarted = false; logAtNewStart = 0; hitsAtNewStart = 0; inoAtNewStart = 0; startState: string | null = null;
  stopBackups: readonly string[] | null = null; startBackups: readonly string[] = [];
  failStop: boolean;
  onNewStart = (): void => undefined;
  private server: Server | null = null; private readonly sb: Sandbox; private readonly host: FakeHost; private readonly faults: Faults;
  constructor(sb: Sandbox, host: FakeHost, faults: Faults) { [this.sb, this.host, this.faults, this.failStop] = [sb, host, faults, faults.failStop === true]; }
  onStart(): void {
    const id = currentId(this.sb);
    const meta = parseJson(readFileSync(join(this.sb.installRoot, "versions", id, "release-metadata.json"), "utf8"), MetaSchema);
    this.running = { id, buildId: meta.buildId ?? "", version: meta.version, seq: meta.releaseSeq ?? null };
    if (id !== NEW) return;
    if (!this.newStarted) {
      [this.newStarted, this.logAtNewStart, this.hitsAtNewStart, this.startBackups] = [true, this.log.length, this.hits.length, upgradeBackups(this.sb)];
      this.startState = existsSync(stateFile(this.sb)) ? readFileSync(stateFile(this.sb), "utf8") : "";
    }
    this.onNewStart();
    this.inoAtNewStart = statSync(this.sb.dbFile).ino;
  }
  async exec(bin: string, args: readonly string[], timeoutMs: number, opts?: Parameters<ServicePlatformAdapter["runCommand"]>[3]): Promise<CommandExecResult> {
    const cmd = `${basename(bin)} ${args.join(" ")}`;
    if (isStopCmd(cmd)) this.stopBackups ??= upgradeBackups(this.sb);
    if ((this.failStop || (this.faults.failStopAfterNew === true && this.newStarted)) && isStopCmd(cmd)) return STOP_DENIED;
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

/** receipt / execPath / stopPolls / tailscale 同 createWorld，只有 receipt 传 null 不同：这里按没传算，用默认收据；shimNode 是已装替身绑的 node（默认替身自带运行时）；nodeVersion 见 TreeOptions，用在已装的旧版上。 */
export interface UpgradeWorldOptions extends Faults {
  readonly receipt?: unknown; readonly execPath?: string; readonly stopPolls?: number; readonly tailscale?: TailscaleFixture; readonly shimNode?: (sb: Sandbox) => string; readonly nodeVersion?: string;
}
export interface UpgradeWorld { readonly sb: Sandbox; readonly host: FakeHost; readonly board: Board }
const boards: Board[] = [];
export async function disposeUpgradeWorlds(): Promise<void> {
  for (const b of boards.splice(0)) await b.close();
  await disposeWorlds();
}

/** 已托管安装的 0.9.0（带钉死公钥、buildId、看板 dist、默认编排表）+ 跑着的托管常驻服务 + 替身（默认绑可执行桩 <shimsDir>/runtime/node）+ 看板桩。 */
export async function upgradeWorld(o: UpgradeWorldOptions = {}): Promise<UpgradeWorld> {
  const hook = { start: (): void => undefined };
  const { sb, host } = await createWorld({
    running: true, receipt: o.receipt ?? DEFAULT_RECEIPT, stopPolls: o.stopPolls ?? 0, tailscale: o.tailscale ?? { https: false }, ...(o.execPath !== undefined ? { execPath: o.execPath } : {}),
    onStartNew: () => { hook.start(); },
  });
  const board = new Board(sb, host, o);
  boards.push(board);
  hook.start = () => { board.onStart(); };
  sb.env["ORCA_PORT"] = String(await board.listen());
  const tree = o.nodeVersion !== undefined ? { nodeVersion: o.nodeVersion } : {};
  for (const [rel, text, mode] of versionFiles(OLD, 9, BUILD_ID, "pinned", tree)) await writeText(join(sb.versionDir, rel), text, mode);
  await seedInstalledService(sb).then(() => writeText(shimNodeOf(sb), `#!/bin/sh\necho v${NODE}\n`, 0o755)).then(() => seedInstalledShims(sb, o.shimNode?.(sb) ?? shimNodeOf(sb)));
  return { sb, host, board };
}

export async function runUp(w: UpgradeWorld, argv: readonly string[], extraEnv: Readonly<Record<string, string>> = {}): Promise<CliRun> {
  const [out, base] = [{ stdout: "", stderr: "" }, w.host.adapter];
  const serviceAdapter: ServicePlatformAdapter = { ...base, runCommand: (bin, args, t, opts) => w.board.exec(bin, args, t, opts), isProcessAlive: async (pid) => pid === process.pid || (await base.isProcessAlive?.(pid)) === true };
  const deps = createDefaultCliDeps({
    env: { ...w.sb.env, ...extraEnv }, homeDir: w.sb.home, realHomeDir: w.sb.home, cwd: w.sb.root, writeStdout: (t) => { out.stdout += t; }, writeStderr: (t) => { out.stderr += t; },
    serviceAdapter, runTailscaleCommand: w.host.tailscaleRunner, fetchImpl: (request) => globalThis.fetch(request),
  });
  return { exitCode: await runOrcaCli(argv, deps), ...out };
}

/** 造包并跑 `orca upgrade --archive … [extraArgs] --yes`。 */
export async function runUpgrade(w: UpgradeWorld, rel: ReleaseOptions = {}, extraArgs: readonly string[] = [], extraEnv: Readonly<Record<string, string>> = {}): Promise<CliRun> {
  return runUp(w, ["upgrade", ...(await buildRelease(w.sb, rel)), ...extraArgs, "--yes"], extraEnv);
}
