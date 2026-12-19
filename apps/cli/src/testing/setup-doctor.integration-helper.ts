// #857 验收预写共用桩：一次性隔离沙盒（临时 HOME + ORCA_HOME + ORCA_ISOLATED_RUN=1 + ORCA_INSTALL_ROOT，PATH 只含沙盒假命令与 /usr/bin:/bin）、
// 托管安装版本目录与收据、隔离 SQLite 库、假常驻服务平台（systemd / launchd / loginctl 在内存里答，文件读写落沙盒真实目录且只许写沙盒）、
// 回环 /health 桩（127.0.0.1 随机端口，带 buildId）、可注入的只读 Tailscale 替身，以及跑 CLI 的入口。全局 fetch 只放行回环地址，
// 进程环境的 PATH / HOME 临时换成沙盒的；sudo / curl / wget 只记账不执行。绝不碰交办人真实目录、服务、替身或 Tailscale。
//
// 本组测试对实现只做这几条黑盒约定（其余一概不锁）：
// 1. 版本目录 `<install_root>/versions/<ver>/` 自带防泄露替身快照于 `app/shims/`（与 tools/guard/install-shims 产出的 releases/<ver>/ 同结构：
//    manifest.json + check-git-push.mjs + check-outbound-github.mjs + git-push-hooks/pre-push），受保护 gitleaks 随包放在 `bin/gitleaks`
//    （沙盒 PATH 上也备了一份同版本的假 gitleaks，任取其一即可）。
// 2. 收据只含 #857 列出的字段（installMethod / version / releaseSeq / buildId / installedAt）时必须算合法。
// 3. `--json` 输出里每项检查是带 `status` 字符串和 `id`（或 name / key / check / code）字段的对象；status 为 pass / ok / passed / success
//    算通过，not_applicable / skipped 算不适用，其余都算异常。
// 4. 常驻服务的启停与查询走 serviceAdapter.runCommand（systemctl / launchctl / loginctl），/health 打到服务环境里的 ORCA_PORT。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { arch, platform, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseJson } from "@orca-board/contract";
import { resolveInstallPaths, resolveRuntimePaths } from "@orca-board/host-runtime";
import { vi } from "vitest";
import { z } from "zod";
import {
  buildServiceEnvironment, createDefaultCliDeps, renderSystemdEnvFile, renderSystemdUnit, resolveServiceFiles, resolveServiceIdentity, runOrcaCli,
  type CommandExecResult, type ServiceDefinitionSpec, type ServicePlatformAdapter, type TailscaleCommandRunner,
} from "../index.ts";

export type Env = Record<string, string>; export const VERSION = "0.9.0";
export const BUILD_ID = "build-857-a";
export const SECRETS = { host: "secret-host-857", tailnet: "tail857abc.ts.net", ownerHome: "/Users/orca-verify-857" } as const;
export const OLD_MARK = "old-checkout-857";
export const ROWS = { devices: 2, agents: 3 };
export const DEFAULT_RECEIPT = { installMethod: "official-script", version: VERSION, releaseSeq: 9, buildId: BUILD_ID, installedAt: "2026-12-01T00:00:00.000Z" };

function layout(root: string) {
  const [home, orcaHome, fakeBin] = [join(root, "home"), join(root, "orca-home"), join(root, "fake-bin")];
  const env: Env = { HOME: home, USER: "orca-verify", LOGNAME: "orca-verify", ORCA_HOME: orcaHome, ORCA_ISOLATED_RUN: "1", ORCA_LANG: "en", PATH: [fakeBin, "/usr/bin", "/bin"].join(delimiter), ORCA_TAILSCALE_BIN: join(fakeBin, "tailscale"), ORCA_TAILSCALE_APP_BIN: join(fakeBin, "tailscale") };
  const [{ installRoot, binDir, shimsDir }, rt] = [resolveInstallPaths({ env, homeDir: home }), resolveRuntimePaths({ env, homeDir: home })];
  env["ORCA_INSTALL_ROOT"] = installRoot;
  const current = join(installRoot, "current");
  return { root, home, orcaHome, fakeBin, env, callLog: join(root, "calls.log"), installRoot, versionDir: join(installRoot, "versions", VERSION), currentNode: join(current, "bin", "node"), serverEntry: join(current, "app", "apps", "server", "src", "index.ts"), receiptFile: join(installRoot, "install-receipt.json"), binDir, shimsDir, configFile: rt.configFile, dbFile: rt.dbFile, backupsDir: rt.backupsDir, stateDir: rt.stateDir };
}
export type Sandbox = ReturnType<typeof layout>;

export const writeText = async (filePath: string, content: string, mode = 0o644): Promise<void> => { await mkdir(dirname(filePath), { recursive: true }); await writeFile(filePath, content, "utf8"); await chmod(filePath, mode); };
export const readText = (filePath: string): Promise<string> => readFile(filePath, "utf8");

/** 假命令：每次被调用都把「名字 参数」追加到 callLog，再执行 body。 */
export async function fakeCommand(sb: Sandbox, name: string, body: string, dir = sb.fakeBin): Promise<string> {
  await writeText(join(dir, name), `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> '${sb.callLog}'\n${body}\n`, 0o755);
  return join(dir, name);
}
export const calls = async (sb: Sandbox): Promise<readonly string[]> => (existsSync(sb.callLog) ? (await readText(sb.callLog)).split("\n").filter((l) => l.length > 0) : []);

export interface TailscaleFixture { readonly https: boolean; readonly serveFails?: boolean }
const DNS = `${SECRETS.host}.${SECRETS.tailnet}`;
const tailscaleStatusJson = (fx: TailscaleFixture): string => JSON.stringify({ BackendState: "Running", MagicDNSSuffix: SECRETS.tailnet, CurrentTailnet: { MagicDNSEnabled: true, MagicDNSSuffix: SECRETS.tailnet }, CertDomains: fx.https ? [DNS] : [], Self: { DNSName: `${DNS}.` } });

/** 沙盒 PATH 上的假命令：hc（可选版本）、AI 命令、gitleaks、tailscale（只答只读查询），以及一调用就记账并失败的 curl / wget / sudo / loginctl。 */
async function seedTools(sb: Sandbox, hc: string | null, ai: readonly string[], ts: TailscaleFixture): Promise<void> {
  if (hc !== null) await fakeCommand(sb, "hc", `echo "hc ${hc}"`);
  for (const name of ai) await fakeCommand(sb, name, `echo "${name} 1.0.0"`);
  await fakeCommand(sb, "gitleaks", "echo 8.30.1");
  for (const name of ["curl", "wget", "sudo"]) await fakeCommand(sb, name, "exit 1");
  await fakeCommand(sb, "loginctl", 'case "$1" in show-user) echo Linger=no ;; *) echo "Access denied" >&2; exit 1 ;; esac');
  await writeText(join(sb.root, "ts-status.json"), tailscaleStatusJson(ts));
  await fakeCommand(sb, "tailscale", `case "$1 $2" in "status --json") cat '${join(sb.root, "ts-status.json")}' ;; "serve status") echo "{}" ;; "version "*) echo 1.80.0 ;; esac`);
}

async function seedShimSnapshot(dir: string): Promise<void> {
  for (const entry of ["check-git-push.mjs", "check-outbound-github.mjs", "owner-quote.mjs"]) await writeText(join(dir, entry), "export {};\n");
  await writeText(join(dir, "manifest.json"), `${JSON.stringify({ version: "snap-857", sourceCommit: null })}\n`).then(() => writeText(join(dir, "git-push-hooks", "pre-push"), "#!/bin/sh\nexit 0\n", 0o755));
}

/** 托管安装：versions/<ver>/（假 node、入口、看板壳、替身快照、gitleaks、release-metadata.json）+ 相对软链 current + POSIX 包装启动器 + 收据（null 表示不写）。 */
async function seedManagedInstall(sb: Sandbox, receipt: unknown): Promise<void> {
  const v = sb.versionDir;
  for (const [rel, body] of [["node", "echo v26.13.1"], ["orca", "exit 0"], ["gitleaks", "echo 8.30.1"]] as const) await writeText(join(v, "bin", rel), `#!/bin/sh\n${body}\n`, 0o755);
  for (const rel of ["apps/server/src/index.ts", "apps/cli/src/bin.ts", "apps/board/dist/index.html"]) await writeText(join(v, "app", rel), "export {};\n");
  await seedShimSnapshot(join(v, "app", "shims"));
  const target = `${platform() === "darwin" ? "darwin" : "linux"}-${arch() === "arm64" ? "arm64" : "x64"}`;
  await writeText(join(v, "release-metadata.json"), `${JSON.stringify({ schemaVersion: 1, version: VERSION, releaseSeq: 9, tag: `v${VERSION}`, commitSha: "a".repeat(40), target, nodeVersion: "26.13.1", builtAt: "2026-12-01T00:00:00.000Z" }, null, 2)}\n`);
  await symlink(join("versions", VERSION), join(sb.installRoot, "current"));
  await writeText(join(sb.binDir, "orca"), `#!/bin/sh\nexec '${join(sb.installRoot, "current", "bin", "orca")}' "$@"\n`, 0o755);
  if (receipt !== null) await writeText(sb.receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
}

/** 已装好的防泄露替身（按 tools/guard/install-shims 启动脚本格式手写），nodeBin 决定替身绑定哪条 node 路径。 */
export async function seedInstalledShims(sb: Sandbox, nodeBin: string): Promise<void> {
  const snap = join(sb.shimsDir, "releases", "snap-857");
  const privateCfg = join(sb.home, ".config", "orca-board", "gitleaks-private.toml");
  await seedShimSnapshot(snap);
  await writeText(join(sb.shimsDir, "bin", "gitleaks"), "#!/bin/sh\necho 8.30.1\n", 0o755);
  await writeText(privateCfg, 'title = "private"\n', 0o600);
  for (const [bin, entry] of [["git", "check-git-push"], ["gh", "check-outbound-github"]] as const) {
    const vars = [`ORCA_BOARD_SHIM_VERSION='snap-857'`, `ORCA_BOARD_SHIM_DIGEST='${"0".repeat(64)}'`, `ORCA_BOARD_NODE_BIN='${nodeBin}'`, `ORCA_BOARD_GITLEAKS_BIN='${join(sb.shimsDir, "bin", "gitleaks")}'`, `ORCA_BOARD_PRIVATE_GITLEAKS='${privateCfg}'`];
    await writeText(join(sb.binDir, bin), `#!/bin/bash\n${vars.map((l) => `${l} \\`).join("\n")}\nexec '${nodeBin}' '${snap}/${entry}.mjs' "$@"\n`, 0o755);
  }
}

/** 已装好的托管常驻服务（Linux unit + EnvironmentFile，指向 current/bin/node）。 */
export async function seedInstalledService(sb: Sandbox): Promise<void> {
  const id = resolveServiceIdentity({ isolated: true, orcaHome: sb.orcaHome });
  if (!id.ok) throw new Error("service identity");
  const paths = resolveServiceFiles({ platform: "linux", homeDir: sb.home, env: sb.env, stateDir: sb.stateDir, identity: id.identity });
  const environment = buildServiceEnvironment({ platform: "linux", env: sb.env, homeDir: sb.home, nodePath: sb.currentNode });
  const spec: ServiceDefinitionSpec = { platform: "linux", identity: id.identity, paths, nodePath: sb.currentNode, serverEntryPath: sb.serverEntry, environment };
  await writeText(paths.serviceFile, renderSystemdUnit(spec));
  if (paths.envFile !== null) await writeText(paths.envFile, renderSystemdEnvFile(environment), 0o600);
}

/** 隔离 SQLite 库（回滚日志模式，读它不会生出 -wal/-shm），含真实 devices / agent_records 行。 */
export async function seedDatabase(dbFile: string, userVersion = 17): Promise<void> {
  const db = await mkdir(dirname(dbFile), { recursive: true }).then(() => new DatabaseSync(dbFile));
  db.exec("CREATE TABLE devices (device_id TEXT PRIMARY KEY, name TEXT NOT NULL, paired_at TEXT NOT NULL) STRICT; CREATE TABLE agent_records (agent_id TEXT PRIMARY KEY, terminal_id TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;");
  for (let i = 0; i < ROWS.devices; i += 1) db.prepare("INSERT INTO devices VALUES (?, ?, ?)").run(`dev-${String(i)}`, `phone ${String(i)}`, "2026-12-01T00:00:00Z");
  for (let i = 0; i < ROWS.agents; i += 1) db.prepare("INSERT INTO agent_records VALUES (?, ?, ?)").run(`agent-${String(i)}`, `term-${String(i)}`, "2026-12-01T00:00:00Z");
  db.exec(`PRAGMA user_version = ${String(userVersion)}`);
  db.close();
}

const CountSchema = z.object({ n: z.number() });
export function countRows(dbFile: string): { readonly devices: number; readonly agents: number } {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const [devices, agents] = ["devices", "agent_records"].map((table) => CountSchema.parse(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).n);
  db.close();
  return { devices: devices ?? -1, agents: agents ?? -1 };
}
export const addDeviceRow = (dbFile: string): void => { const db = new DatabaseSync(dbFile); db.prepare("INSERT INTO devices VALUES (?, ?, ?)").run("dev-extra", "written by new service", "2026-12-19T00:00:00Z"); db.close(); };

/** 整棵目录的快照：相对路径 → 类型 + 大小 + 权限 + mtime（软链记目标），用来比对「零写入」。 */
export async function snapshotTree(root: string, out = new Map<string, string>(), dir = root): Promise<ReadonlyMap<string, string>> {
  for (const full of (await readdir(dir)).sort().map((name) => join(dir, name))) {
    const info = await lstat(full);
    out.set(relative(root, full), `${info.isSymbolicLink() ? `link:${await readlink(full)}` : info.isDirectory() ? "dir" : "file"}:${String(info.size)}:${String(info.mode)}:${String(info.mtimeMs)}`);
    if (info.isDirectory()) await snapshotTree(root, out, full);
  }
  return out;
}
export async function findFiles(root: string, match: (filePath: string, content: string) => boolean): Promise<readonly string[]> {
  const found: string[] = [];
  for (const [rel, desc] of await snapshotTree(root)) if (desc.startsWith("file:") && match(join(root, rel), await readText(join(root, rel)))) found.push(join(root, rel));
  return found;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const parseDoc = (stdout: string): unknown => parseJson(stdout, z.unknown());
function walkObjects(value: unknown, visit: (obj: Record<string, unknown>) => void): void {
  if (isRecord(value)) visit(value);
  for (const child of Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : []) walkObjects(child, visit);
}
export interface CheckView { readonly id: string; readonly status: string; readonly text: string }
export const isPass = (status: string): boolean => /^(?:pass|passed|ok|success)$/iu.test(status);
const isSkip = (status: string): boolean => /^(?:not_applicable|n\/a|skipped|skip)$/iu.test(status);
export function listChecks(doc: unknown): readonly CheckView[] {
  const out: CheckView[] = [];
  walkObjects(doc, (obj) => {
    const id = ["id", "name", "key", "check", "code"].map((k) => obj[k]).find((v): v is string => typeof v === "string");
    if (typeof obj["status"] === "string" && id !== undefined) out.push({ id, status: obj["status"], text: JSON.stringify(obj) });
  });
  return out;
}
export const findCheck = (doc: unknown, idPattern: RegExp): CheckView | undefined => listChecks(doc).find((c) => idPattern.test(c.id));
export const anomalies = (doc: unknown): readonly CheckView[] => listChecks(doc).filter((c) => !isPass(c.status) && !isSkip(c.status));
/** 是否给出「外部包管理器托管」判定：名字含 external 的字段为真（或写明 brew / nix / system 等），或名字含 external / package manager 的检查项非通过。 */
export function hasExternalVerdict(doc: unknown): boolean {
  const values: unknown[] = [];
  walkObjects(doc, (obj) => { for (const [key, value] of Object.entries(obj)) if (/external/iu.test(key)) values.push(value); });
  const truthy = values.some((v) => v === true || (typeof v === "string" && /external|brew|nix|system|package/iu.test(v)) || (isRecord(v) && Object.values(v).includes(true)));
  return truthy || listChecks(doc).some((c) => /external|package.?manager/iu.test(c.id) && !isPass(c.status) && !isSkip(c.status));
}

const OK: CommandExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null };
const res = (exitCode: number, stdout: string, stderr = ""): CommandExecResult => ({ ...OK, exitCode, stdout, stderr });
const START = new Set(["start", "restart", "reload-or-restart", "try-restart", "bootstrap", "kickstart"]);
const STOP = new Set(["stop", "kill", "bootout"]);
const isManager = (cmd: string): boolean => /^(?:systemctl|launchctl) /u.test(cmd);
export const isStartCmd = (cmd: string): boolean => isManager(cmd) && (cmd.split(" ").some((w) => START.has(w)) || (cmd.includes(" enable ") && cmd.includes(" --now")));
export const isStopCmd = (cmd: string): boolean => isManager(cmd) && (cmd.split(" ").some((w) => STOP.has(w)) || (cmd.includes(" disable ") && cmd.includes(" --now")));
export const isMutatingCmd = (cmd: string): boolean => /^(?:systemctl|launchctl|loginctl) .*\b(?:start|restart|stop|kill|enable|disable|daemon-reload|bootstrap|bootout|kickstart|load|unload|enable-linger)\b/u.test(cmd);

/** execPath 给函数时按沙盒算（如版本目录下的 node）；stopPolls 是停服后旧进程还要被查询几次才真正退出；onStartNew 在新服务文件被拉起时触发。 */
export interface HostOptions { readonly platform?: "linux" | "darwin"; readonly execPath?: string | ((sb: Sandbox) => string); readonly running?: boolean; readonly runningBuildId?: string; readonly newBuildId?: string; readonly stopPolls?: number; readonly onStartNew?: () => void }
export interface CommandRecord { readonly cmd: string; readonly unit: string; readonly newPidAlive: boolean; readonly timeoutMs: number }
interface SpawnOpts { readonly env?: Readonly<Record<string, string | undefined>> }

export class FakeHost {
  readonly commands: CommandRecord[] = []; readonly writes: string[] = []; readonly healthHits: string[] = []; readonly tailscaleCalls: string[] = [];
  readonly serviceFile: string; readonly adapter: ServicePlatformAdapter; readonly tailscaleRunner: TailscaleCommandRunner;
  tailscale: TailscaleFixture = { https: false };
  up = false;
  private buildId: string; private pid = 0; private nextPid = 3_985_700; private pending = 0; private now = 1_766_000_000_000; private server: Server | null = null;
  private readonly newPids = new Set<number>(); private readonly alive = new Set<number>(); private readonly sb: Sandbox; private readonly opts: HostOptions;

  constructor(sb: Sandbox, opts: HostOptions = {}) {
    [this.sb, this.opts] = [sb, opts];
    const id = resolveServiceIdentity({ isolated: true, orcaHome: sb.orcaHome });
    if (!id.ok) throw new Error("service identity");
    this.serviceFile = resolveServiceFiles({ platform: opts.platform ?? "linux", homeDir: sb.home, env: sb.env, stateDir: sb.stateDir, identity: id.identity }).serviceFile;
    [this.buildId, this.adapter, this.tailscaleRunner] = [opts.runningBuildId ?? "build-857-old", this.buildAdapter(), (args) => this.answerTailscale(args.join(" "))];
    if (opts.running === true) this.spawn(false);
  }

  async listen(): Promise<number> {
    const server = createServer((req, reply) => {
      this.healthHits.push(req.url ?? "");
      if (!this.up) req.socket.destroy();
      else if (req.url !== "/health") reply.writeHead(404).end();
      else reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, shuttingDown: false, pid: this.pid, startedAt: "2026-12-19T00:00:00.000Z", contractVersion: "verify-857", buildId: this.buildId, releaseVersion: VERSION, releaseSeq: 9 }));
    });
    await new Promise<void>((done) => { this.server = server.listen(0, "127.0.0.1", () => { done(); }); });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("health stub address");
    return address.port;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (server !== null) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => { done(); }); });
  }

  /** 服务文件此刻是哪一版：new 指向 current/bin/node，old 指向旧检出。 */
  async unitKind(): Promise<string> {
    const text = existsSync(this.serviceFile) ? await readText(this.serviceFile) : null;
    return text === null ? "none" : text.includes(this.sb.currentNode) ? "new" : text.includes(OLD_MARK) ? "old" : "other";
  }

  private spawn(isNew: boolean): void {
    this.alive.delete(this.pid);
    [this.pid, this.nextPid, this.pending, this.up] = [this.nextPid, this.nextPid + 1, 0, true];
    for (const set of isNew ? [this.alive, this.newPids] : [this.alive]) set.add(this.pid);
  }

  private queryAlive(pid: number): boolean {
    this.pending = Math.max(0, this.pending - 1);
    if (!this.up && this.pending === 0) this.alive.delete(this.pid);
    return this.alive.has(pid);
  }

  private async switchService(cmd: string): Promise<void> {
    if (isStopCmd(cmd) && this.up) [this.up, this.pending] = [false, this.opts.stopPolls ?? 0];
    if (isStopCmd(cmd) && this.pending === 0) this.alive.delete(this.pid);
    if (!isStartCmd(cmd)) return;
    const isNew = (await this.unitKind()) === "new";
    this.spawn(isNew);
    this.buildId = isNew ? (this.opts.newBuildId ?? "build-857-new") : "build-857-old";
    if (isNew) this.opts.onStartNew?.();
  }

  private launchctlAnswer(args: readonly string[]): CommandExecResult {
    if (args[0] !== "print") return OK;
    if (/^(?:gui|user)\/\d+$/u.test(args[1] ?? "")) return res(0, "domain ok\n");
    return this.up || this.queryAlive(this.pid) ? res(0, `\tstate = running\n\tpid = ${String(this.pid)}\n`) : res(113, "", "Could not find service in domain");
  }

  private systemctlAnswer(args: readonly string[]): CommandExecResult {
    const sub = args.find((a) => !a.startsWith("-")) ?? "";
    if (sub !== "show" && sub !== "is-active") return OK;
    const running = this.up || this.queryAlive(this.pid);
    const active = this.up ? "active" : running ? "deactivating" : "inactive";
    if (sub === "is-active") return res(active === "active" ? 0 : 3, `${active}\n`);
    return res(0, `LoadState=${existsSync(this.serviceFile) ? "loaded" : "not-found"}\nActiveState=${active}\nSubState=${this.up ? "running" : "dead"}\nMainPID=${String(running ? this.pid : 0)}\nUnitFileState=enabled\nExecMainStatus=0\n`);
  }

  private async run(bin: string, args: readonly string[], timeoutMs: number, opts?: SpawnOpts): Promise<CommandExecResult> {
    const [name, cmd] = [basename(bin), `${basename(bin)} ${args.join(" ")}`];
    this.commands.push({ cmd, unit: await this.unitKind(), newPidAlive: [...this.newPids].some((p) => this.alive.has(p)), timeoutMs });
    await this.switchService(cmd);
    if (name === "systemctl") return this.systemctlAnswer(args);
    if (name === "launchctl") return this.launchctlAnswer(args);
    if (name === "loginctl") return args.includes("show-user") ? res(0, "Linger=no\n") : args.includes("enable-linger") ? res(1, "", "Could not enable linger: Access denied") : OK;
    const fakePid = args.map((a) => Number.parseInt(a.replace(/^-p/u, ""), 10)).find((n) => n >= 3_985_700);
    if (name === "kill" || name === "ps") return fakePid !== undefined && this.queryAlive(fakePid) ? res(0, `${String(fakePid)}\n`) : res(1, "", "No such process");
    if (["sudo", "curl", "wget"].includes(name)) return res(1, "", "blocked in test");
    return spawnInSandbox(this.sb, name, args, timeoutMs, opts?.env);
  }

  private answerTailscale(joined: string): ReturnType<TailscaleCommandRunner> {
    this.tailscaleCalls.push(joined);
    if (joined === "status --json") return Promise.resolve({ ok: true, stdout: tailscaleStatusJson(this.tailscale) });
    if (this.tailscale.serveFails !== true) return Promise.resolve({ ok: true, stdout: "{}" });
    return Promise.resolve({ ok: false, kind: "failed", detail: `open ${SECRETS.ownerHome}/Library/Containers/io.tailscale/${SECRETS.host}.${SECRETS.tailnet}: permission denied (${this.sb.home})` });
  }

  private buildAdapter(): ServicePlatformAdapter {
    const inside = (p: string): string => { if (!isAbsolute(p) || !p.startsWith(`${this.sb.root}/`)) throw new Error(`fake platform refuses to touch ${p}`); return p; };
    const exec = this.opts.execPath;
    return {
      platform: this.opts.platform ?? "linux", execPath: typeof exec === "function" ? exec(this.sb) : (exec ?? this.sb.currentNode), getUid: () => 501,
      runCommand: (bin, args, timeoutMs, options) => this.run(bin, args, timeoutMs, options),
      writeFileAtomic: async (p, content, mode) => { this.writes.push(inside(p)); await writeText(`${p}.fake-tmp`, content, mode); await rename(`${p}.fake-tmp`, p); },
      readFileIfExists: async (p) => (existsSync(p) ? readText(p) : null),
      removeFileIfExists: async (p) => { this.writes.push(inside(p)); return existsSync(p) ? unlink(p).then(() => true) : false; },
      fileExists: (p) => Promise.resolve(existsSync(p)),
      fetchImpl: (request) => globalThis.fetch(request),
      sleep: (ms) => { this.now += ms; return Promise.resolve(); },
      nowMs: () => this.now,
      isProcessAlive: (pid) => this.queryAlive(pid),
    };
  }
}

/** 未知命令只在沙盒 PATH 里找（找不到按 ENOENT 答），用沙盒环境执行。 */
function spawnInSandbox(sb: Sandbox, name: string, args: readonly string[], timeoutMs: number, env?: Readonly<Record<string, string | undefined>>): Promise<CommandExecResult> {
  const pathValue = sb.env["PATH"] ?? "";
  const resolved = name.includes("/") ? name : pathValue.split(delimiter).map((d) => join(d, name)).find((p) => existsSync(p));
  if (resolved === undefined || !existsSync(resolved)) return Promise.resolve({ exitCode: null, stdout: "", stderr: `${name}: not found`, timedOut: false, spawnErrorCode: "ENOENT" });
  return new Promise((done) => execFile(resolved, [...args], { env: { ...sb.env, ...env, PATH: pathValue }, timeout: timeoutMs > 0 ? Math.min(timeoutMs, 4_000) : 4_000 }, (err, stdout, stderr) => {
    done({ exitCode: err === null ? 0 : typeof err.code === "number" ? err.code : 1, stdout, stderr, timedOut: err?.killed === true, spawnErrorCode: null });
  }));
}

export const outboundUrls: string[] = [];
export interface CliRun { readonly exitCode: number; readonly stdout: string; readonly stderr: string }
export async function runCli(sb: Sandbox, host: FakeHost, argv: readonly string[], extraEnv: Env = {}): Promise<CliRun> {
  const out = { stdout: "", stderr: "" };
  const deps = createDefaultCliDeps({
    env: { ...sb.env, ...extraEnv }, homeDir: sb.home, realHomeDir: sb.home, cwd: sb.root,
    writeStdout: (t) => { out.stdout += t; }, writeStderr: (t) => { out.stderr += t; },
    serviceAdapter: host.adapter, runTailscaleCommand: host.tailscaleRunner, fetchImpl: (request) => globalThis.fetch(request),
  });
  return { exitCode: await runOrcaCli(argv, deps), ...out };
}

/** receipt 为收据内容（null 表示不写收据）；managed / db 为 false 时不铺托管安装 / 隔离库。 */
export interface WorldOptions extends HostOptions { readonly hc?: string | null; readonly ai?: readonly string[]; readonly receipt?: unknown; readonly managed?: boolean; readonly db?: boolean; readonly tailscale?: TailscaleFixture }
const [hosts, roots]: [FakeHost[], string[]] = [[], []];
const NATIVE_FETCH = globalThis.fetch.bind(globalThis);

/** 一键备好沙盒：假命令、托管安装与收据、隔离库、假服务平台 + /health 桩（端口写进 ORCA_PORT），并守住外联与进程环境。 */
export async function createWorld(opts: WorldOptions = {}): Promise<{ readonly sb: Sandbox; readonly host: FakeHost }> {
  const sb = layout(await realpath(await mkdtemp(join(tmpdir(), "orca-verify-857-"))));
  const ts = opts.tailscale ?? { https: false };
  roots.push(sb.root);
  await mkdir(sb.home, { recursive: true });
  await seedTools(sb, opts.hc === undefined ? "0.1.23" : opts.hc, opts.ai ?? ["claude", "codex"], ts);
  if (opts.managed !== false) await seedManagedInstall(sb, opts.receipt === undefined ? DEFAULT_RECEIPT : opts.receipt);
  if (opts.db !== false) await seedDatabase(sb.dbFile);
  const host = new FakeHost(sb, opts);
  hosts.push(Object.assign(host, { tailscale: ts }));
  sb.env["ORCA_PORT"] = String(await host.listen());
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new Request(input, init).url;
    if (/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//u.test(url)) return NATIVE_FETCH(input, init);
    outboundUrls.push(url);
    return Promise.reject(new Error(`outbound network blocked in test: ${url}`));
  });
  vi.stubEnv("PATH", sb.env["PATH"]).stubEnv("HOME", sb.home);
  return { sb, host };
}

export async function disposeWorlds(): Promise<void> {
  for (const host of hosts.splice(0)) await host.close();
  outboundUrls.length = 0;
  vi.unstubAllEnvs().restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
}
