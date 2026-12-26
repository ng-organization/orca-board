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

interface TreeOptions { readonly nodeVersion?: string; readonly nextModel?: string; readonly brokenNode?: boolean }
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
interface Faults { readonly badBuild?: boolean; readonly staleIndex?: boolean; readonly failStopAfterNew?: boolean; readonly failStop?: boolean }
const STOP_DENIED: CommandExecResult = { exitCode: 1, stdout: "", stderr: "Failed to stop unit: Access denied", timedOut: false, spawnErrorCode: null };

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

export interface UpgradeWorldOptions extends Faults {
  readonly receipt?: unknown; readonly execPath?: string; readonly stopPolls?: number; readonly tailscale?: TailscaleFixture; readonly shimNode?: (sb: Sandbox) => string; readonly nodeVersion?: string;
}
export interface UpgradeWorld { readonly sb: Sandbox; readonly host: FakeHost; readonly board: Board }
const boards: Board[] = [];
export async function disposeUpgradeWorlds(): Promise<void> {
  for (const b of boards.splice(0)) await b.close();
  await disposeWorlds();
}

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

export async function runUpgrade(w: UpgradeWorld, rel: ReleaseOptions = {}, extraArgs: readonly string[] = [], extraEnv: Readonly<Record<string, string>> = {}): Promise<CliRun> {
  return runUp(w, ["upgrade", ...(await buildRelease(w.sb, rel)), ...extraArgs, "--yes"], extraEnv);
}
