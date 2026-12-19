// #877 验收预写（AC1 + AC2 预检）：orca upgrade 正式版来源（Ed25519 验签 / sha256 / 防降级）、--from-checkout 检出来源、外部托管拒绝、
// upgrade.lock 互斥与死锁回收、upgrade-state.json 残局与 --resume、停服前 4 项预检。切换 / 核对 / 自动与手动退回见 release.rollback.integration.test.ts，
// 卸载见 release.uninstall.integration.test.ts。全部经 runOrcaCli + createDefaultCliDeps 跑在 setup-doctor.integration-helper.ts 的一次性沙盒里。
// 对实现只做这几条黑盒口径约定（三个文件共用，其余一概不锁）：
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
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { basename, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import {
  InstalledReleaseMetadataSchema, RELEASE_PUBLIC_KEY_REPO_PATH, RELEASE_TARGETS, buildReleaseSigningPayload, formatReleaseArchiveFilename, parseJson,
  resolveReleaseTarget, serializeReleaseManifest, serializeReleaseSignatureFile,
} from "@orca-board/contract";
import { ORCHESTRATION_OVERRIDE_FILE_NAME, encodeTarArchiveBuffer } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { CLI_EXIT_CODES, computePublicKeyFingerprintHex, createDefaultCliDeps, runOrcaCli, type CommandExecResult, type ServicePlatformAdapter } from "../index.ts";
import {
  BUILD_ID, DEFAULT_RECEIPT, OLD_MARK, VERSION, createWorld, disposeWorlds, isStartCmd, isStopCmd, parseDoc, readText, seedInstalledService, seedInstalledShims,
  writeText, type CliRun, type FakeHost, type Sandbox,
} from "../testing/setup-doctor.integration-helper.ts";

const [OLD, NEW, NEW_BUILD, DEAD_PID, OK] = [VERSION, "0.10.0", "build-877-new", 99_999_999, CLI_EXIT_CODES.OK] as const;
const TARGET = resolveReleaseTarget("linux", process.arch) ?? "linux-x64";
const [KEY_A, KEY_B] = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
interface KeyPair { readonly publicKey: KeyObject; readonly privateKey: KeyObject }
const pemOf = (k: KeyPair): string => k.publicKey.export({ type: "spki", format: "pem" });
const ORCH_TABLE = readFileSync(new URL("../../../../packages/host-runtime/src/config/orchestration-tables.toml", import.meta.url), "utf8");
const GIT = ["/usr/bin/git", "/bin/git"].find((p) => existsSync(p)) ?? "git";
const UNKNOWN = /Unknown command|未知命令|unknown_command/iu;
const execFileP = promisify(execFile);
const [stateFile, lockFile] = [(sb: Sandbox): string => join(sb.stateDir, "upgrade-state.json"), (sb: Sandbox): string => join(sb.stateDir, "upgrade.lock")];
const outOf = (run: CliRun): string => `${run.stdout}\n${run.stderr}`;
const currentId = (sb: Sandbox): string => (existsSync(join(sb.installRoot, "current")) ? basename(readlinkSync(join(sb.installRoot, "current"))) : "none");
const hostPid = (host: FakeHost): number => { const pid: unknown = Reflect.get(host, "pid"); return typeof pid === "number" ? pid : 0; };
const metadata = (version: string, releaseSeq: number, buildId: string): Record<string, unknown> => ({ schemaVersion: 1, version, releaseSeq, tag: `v${version}`, commitSha: "b".repeat(40), target: TARGET, nodeVersion: "26.13.1", builtAt: "2026-12-19T00:00:00.000Z", buildId });

/** 版本目录（也是包根目录）里的文件：[相对路径, 内容, 权限]。 */
function versionFiles(version: string, seq: number, buildId: string, pem: string, brokenNode = false): readonly (readonly [string, string, number])[] {
  const prog = (answer: string): readonly [string, number] => (brokenNode ? ["#!/bin/sh\nexit 1\n", 0o644] : [`#!/bin/sh\necho ${answer}\n`, 0o755]);
  const tag = version.replaceAll(".", "");
  return [
    ["bin/node", ...prog("v26.13.1")], ["bin/orca", ...prog(version)], ["bin/gitleaks", "#!/bin/sh\necho 8.30.1\n", 0o755], ["app/apps/server/src/index.ts", "export {};\n", 0o644], ["app/apps/cli/src/bin.ts", "export {};\n", 0o644],
    ["app/apps/board/dist/index.html", `<!doctype html>\n<script type="module" src="/assets/main-${tag}.js"></script>\n`, 0o644], [`app/apps/board/dist/assets/main-${tag}.js`, `console.log("${tag}");\n`, 0o644],
    [`app/${RELEASE_PUBLIC_KEY_REPO_PATH}`, pem, 0o644], ["app/packages/host-runtime/src/config/orchestration-tables.toml", ORCH_TABLE, 0o644],
    ...["check-git-push.mjs", "check-outbound-github.mjs", "owner-quote.mjs"].map((f) => [`app/shims/${f}`, "export {};\n", 0o644] as const),
    ["app/shims/manifest.json", `${JSON.stringify({ version: `snap-${tag}`, sourceCommit: null })}\n`, 0o644], ["app/shims/git-push-hooks/pre-push", "#!/bin/sh\nexit 0\n", 0o755],
    ["release-metadata.json", `${JSON.stringify(metadata(version, seq, buildId), null, 2)}\n`, 0o644],
  ];
}

interface ReleaseOptions { readonly version?: string; readonly seq?: number; readonly key?: KeyPair; readonly tamper?: boolean; readonly brokenNode?: boolean }
let packCount = 0;
/** 打一份签好名的正式版离线包，返回 `--archive … --manifest … --signature …`。 */
async function buildRelease(sb: Sandbox, o: ReleaseOptions = {}): Promise<readonly string[]> {
  const [version, seq, key, dir] = [o.version ?? NEW, o.seq ?? 10, o.key ?? KEY_A, join(sb.root, "download", String((packCount += 1)))];
  const files = versionFiles(version, seq, NEW_BUILD, pemOf(key), o.brokenNode === true);
  const tar = Buffer.from(gzipSync(encodeTarArchiveBuffer(files.map(([path, text, mode]) => ({ path, kind: "file" as const, content: Buffer.from(text), mode })))));
  const [archive, manifest, signature] = [join(dir, formatReleaseArchiveFilename(version, TARGET)), join(dir, "release-manifest.json"), join(dir, "release-manifest.sig.json")];
  const sha256 = createHash("sha256").update(tar).digest("hex");
  const manifestText = serializeReleaseManifest({
    schemaVersion: 1, version, releaseSeq: seq, tag: `v${version}`, commitSha: "b".repeat(40), publishedAt: "2026-12-19T00:00:00.000Z", nodeVersion: "26.13.1",
    artifacts: RELEASE_TARGETS.map((target) => ({ target, filename: formatReleaseArchiveFilename(version, target), sha256, sizeBytes: tar.length, nodeVersion: "26.13.1" })),
  });
  const signatureBase64 = sign(null, Buffer.from(buildReleaseSigningPayload(manifestText), "utf8"), key.privateKey).toString("base64");
  await mkdir(dir, { recursive: true }).then(() => writeFile(archive, o.tamper === true ? Buffer.concat([tar.subarray(0, -1), Buffer.from([(tar.at(-1) ?? 0) ^ 0xff])]) : tar));
  await writeText(manifest, manifestText);
  await writeText(signature, serializeReleaseSignatureFile({ schemaVersion: 1, algorithm: "ed25519", keyFingerprint: computePublicKeyFingerprintHex(key.publicKey), manifestSha256: createHash("sha256").update(manifestText, "utf8").digest("hex"), signatureBase64, signedAt: "2026-12-19T00:01:00.000Z" }));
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
/** 回环看板桩：按最近一次拉起时 current 指向的版本答 /health 与 GET /；记下拉起新版那一刻实现写出的 upgrade-state.json。 */
class Board {
  running: Running = { id: OLD, buildId: BUILD_ID, version: OLD, seq: 9 };
  startState: string | null = null;
  private server: Server | null = null; private readonly sb: Sandbox; private readonly host: FakeHost;
  constructor(sb: Sandbox, host: FakeHost) { [this.sb, this.host] = [sb, host]; }
  onStart(): void {
    const id = currentId(this.sb);
    const meta = parseJson(readFileSync(join(this.sb.installRoot, "versions", id, "release-metadata.json"), "utf8"), MetaSchema);
    this.running = { id, buildId: meta.buildId ?? "", version: meta.version, seq: meta.releaseSeq ?? null };
    if (id === NEW && this.startState === null) this.startState = existsSync(stateFile(this.sb)) ? readFileSync(stateFile(this.sb), "utf8") : "";
  }
  exec(bin: string, args: readonly string[], timeoutMs: number, opts?: Parameters<ServicePlatformAdapter["runCommand"]>[3]): Promise<CommandExecResult> {
    if (isAbsolute(bin) && bin.startsWith(`${this.sb.root}/`)) return runDirect(this.sb, bin, args, timeoutMs);
    return this.host.adapter.runCommand(bin, args, timeoutMs, opts);
  }
  async listen(): Promise<number> {
    const server = createServer((req, reply) => { if (this.host.up) this.answer(req.url ?? "/", reply); else req.socket.destroy(); });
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
      reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, shuttingDown: false, pid: hostPid(this.host), startedAt: "2026-12-19T00:00:00.000Z", contractVersion: "verify-877", buildId: r.buildId, releaseVersion: r.version, releaseSeq: r.seq }));
      return;
    }
    const rel = url === "/" ? "index.html" : (url.split("?")[0] ?? "").replace(/^\/+/u, "");
    const file = join(this.sb.installRoot, "versions", r.id, "app", "apps", "board", "dist", rel);
    if (rel.includes("..") || !existsSync(file)) reply.writeHead(404).end();
    else reply.writeHead(200, { "content-type": rel.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript" }).end(readFileSync(file));
  }
}

interface World { readonly sb: Sandbox; readonly host: FakeHost; readonly board: Board }
const boards: Board[] = [];
afterEach(async () => { for (const b of boards.splice(0)) await b.close(); await disposeWorlds(); });

/** 已托管安装的 0.9.0（带钉死公钥 A 与 buildId）+ 跑着的托管常驻服务 + 绑替身自带运行时 <shimsDir>/runtime/node（可执行桩）的替身 + 看板桩。 */
async function world(o: { readonly receipt?: unknown; readonly execPath?: string } = {}): Promise<World> {
  const hook = { start: (): void => undefined };
  const { sb, host } = await createWorld({ running: true, receipt: o.receipt ?? DEFAULT_RECEIPT, ...(o.execPath !== undefined ? { execPath: o.execPath } : {}), onStartNew: () => { hook.start(); } });
  const board = new Board(sb, host);
  boards.push(board);
  hook.start = () => { board.onStart(); };
  sb.env["ORCA_PORT"] = String(await board.listen());
  for (const [rel, text, mode] of versionFiles(OLD, 9, BUILD_ID, pemOf(KEY_A))) await writeText(join(sb.versionDir, rel), text, mode);
  await seedInstalledService(sb).then(() => writeText(join(sb.shimsDir, "runtime", "node"), "#!/bin/sh\necho v26.13.1\n", 0o755)).then(() => seedInstalledShims(sb, join(sb.shimsDir, "runtime", "node")));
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

const UNTOUCHED = { current: OLD, versions: [OLD], switched: [], up: true, receipt: DEFAULT_RECEIPT, staging: [] };
async function untouched(w: World): Promise<Record<string, unknown>> {
  const staging = join(w.sb.installRoot, "staging");
  return {
    current: currentId(w.sb), versions: (await readdir(join(w.sb.installRoot, "versions"))).sort(), switched: w.host.commands.filter((c) => isStopCmd(c.cmd) || isStartCmd(c.cmd)).map((c) => c.cmd),
    up: w.host.up, receipt: parseJson(await readText(w.sb.receiptFile), z.unknown()), staging: existsSync(staging) ? await readdir(staging) : [],
  };
}

// ---------- AC1：正式版来源、外部托管拒绝、互斥锁与残局 ----------
it.each(["en", "zh-CN"])("AC1: orca upgrade --help（%s）列出两条来源与 --rollback / --resume / --yes，退出 0，且没有任何跳过验签或放行降级的开关", async (lang) => {
  const w = await world();
  const run = await runUp(w, ["upgrade", "--help"], { ORCA_LANG: lang });
  expect(run.exitCode, run.stderr).toBe(OK);
  expect(["--archive", "--manifest", "--signature", "--from-checkout", "--rollback", "--resume", "--yes"].filter((f) => !run.stdout.includes(f))).toEqual([]);
  expect(run.stdout).not.toMatch(/--(?:no-verify|skip-verify|skip-signature|insecure|allow-downgrade|force)\b/u);
  expect({ cjk: /[一-鿿]/u.test(run.stdout), ...(await untouched(w)) }).toEqual({ cjk: lang === "zh-CN", ...UNTOUCHED });
});

it.each([
  { label: "签名出自另一把钥匙（新包自带该钥匙、环境变量换公钥也无效）", rel: { key: KEY_B }, extra: [], why: /signature|签名/iu },
  { label: "包体被改（sha256 不符）", rel: { tamper: true }, extra: [], why: /sha-?256|checksum|digest|校验|摘要/iu },
  { label: "releaseSeq 等于已装（9）", rel: { seq: 9 }, extra: [], why: /seq|downgrade|older|降级|序号/iu },
  { label: "releaseSeq 低于已装（8）", rel: { version: "0.8.5", seq: 8 }, extra: [], why: /seq|downgrade|older|降级|序号/iu },
  { label: "带 --no-verify / --skip-verify 想跳过验签", rel: { key: KEY_B }, extra: ["--no-verify", "--skip-verify"], why: /verify|option|参数|签名/iu },
])("AC1: 正式版来源 $label 时非 0 拒绝，旧服务、current、版本目录、收据与 staging 原封不动", async ({ rel, extra, why }) => {
  const w = await world();
  await writeText(join(w.sb.root, "key-b.pem"), pemOf(KEY_B));
  const run = await runUp(w, ["upgrade", ...(await buildRelease(w.sb, rel)), ...extra, "--yes"], { ORCA_RELEASE_PUBLIC_KEY: pemOf(KEY_B), ORCA_RELEASE_PUBLIC_KEY_PATH: join(w.sb.root, "key-b.pem") });
  expect(run.exitCode).not.toBe(OK);
  expect(outOf(run)).not.toMatch(UNKNOWN);
  expect(outOf(run)).toMatch(why);
  expect(await untouched(w)).toEqual(UNTOUCHED);
});

it.each([
  { label: "收据标为 external-pm", receipt: { ...DEFAULT_RECEIPT, installMethod: "external-pm" }, execPath: null },
  { label: "实际运行入口落在 Nix 目录", receipt: DEFAULT_RECEIPT, execPath: "/nix/store/0000000000000000000000000000000a-orca-board-0.9.0/bin/node" },
])("AC1: $label 时 orca upgrade 直接拒绝并提示改用外部包管理器升级，不停服、不动安装", async ({ receipt, execPath }) => {
  const w = await world({ receipt, ...(execPath !== null ? { execPath } : {}) });
  const run = await runUp(w, ["upgrade", ...(await buildRelease(w.sb)), "--yes"]);
  expect(run.exitCode).not.toBe(OK);
  expect(outOf(run)).toMatch(/package manager|brew|nix|包管理/iu);
  expect(await untouched(w)).toEqual({ ...UNTOUCHED, receipt });
});

it.each([
  { label: "存活进程（本进程）持有", pid: process.pid, wantOk: false },
  { label: "已退出进程遗留（死锁）", pid: DEAD_PID, wantOk: true },
])("AC1: <stateDir>/upgrade.lock 由 $label 时：存活则拒绝并发升级且不碰锁，已死则自动回收后完成升级并释放锁", async ({ pid, wantOk }) => {
  const w = await world();
  const lock = `${JSON.stringify({ pid, startedAt: "2026-12-19T00:00:00.000Z" })}\n`;
  await writeText(lockFile(w.sb), lock);
  const run = await runUp(w, ["upgrade", ...(await buildRelease(w.sb)), "--yes"]);
  const out = outOf(run);
  expect(out).not.toMatch(UNKNOWN);
  const lockNow = existsSync(lockFile(w.sb)) ? await readText(lockFile(w.sb)) : null;
  expect({ ok: run.exitCode === OK, current: currentId(w.sb), lock: lockNow, stopped: w.host.commands.some((c) => isStopCmd(c.cmd)), hint: wantOk || /lock|锁|in progress|another|正在/iu.test(out) })
    .toEqual({ ok: wantOk, current: wantOk ? NEW : OLD, lock: wantOk ? null : lock, stopped: wantOk, hint: true });
});

it("AC1: 升级在拉起新服务后被 SIGKILL 留下 upgrade-state.json 与死锁时，orca doctor --json 的 stdout 仍是纯 JSON、stderr 给出 --resume / --rollback 指引；orca upgrade --resume --yes 安全收尾", async () => {
  const w = await world();
  const first = await runUp(w, ["upgrade", ...(await buildRelease(w.sb)), "--yes"]);
  expect(first.exitCode, outOf(first)).toBe(OK);
  expect(w.board.startState ?? "", "拉起新服务那一刻必须已写好 upgrade-state.json").not.toBe("");
  await writeText(stateFile(w.sb), w.board.startState ?? "");
  await writeText(lockFile(w.sb), `${JSON.stringify({ pid: DEAD_PID, startedAt: "2026-12-19T00:00:00.000Z" })}\n`);
  const doctor = await runUp(w, ["doctor", "--json"]);
  expect(() => parseDoc(doctor.stdout)).not.toThrow();
  expect({ resume: doctor.stderr.includes("orca upgrade --resume"), rollback: doctor.stderr.includes("orca upgrade --rollback") }).toEqual({ resume: true, rollback: true });
  const resumed = await runUp(w, ["upgrade", "--resume", "--yes"]);
  expect(resumed.exitCode, outOf(resumed)).toBe(OK);
  expect({ state: existsSync(stateFile(w.sb)), lock: existsSync(lockFile(w.sb)), current: currentId(w.sb), running: w.board.running.id, up: w.host.up }).toEqual({ state: false, lock: false, current: NEW, running: NEW, up: true });
});

// ---------- AC1：--from-checkout 检出来源 ----------
async function gitCheckout(sb: Sandbox, state: "clean" | "dirty" | "ahead"): Promise<string> {
  const dir = join(sb.root, "src-checkout");
  const env = { ...sb.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "verify", GIT_AUTHOR_EMAIL: "verify@example.invalid", GIT_COMMITTER_NAME: "verify", GIT_COMMITTER_EMAIL: "verify@example.invalid" };
  const git = (...args: string[]): Promise<unknown> => execFileP(GIT, ["-C", dir, "-c", "commit.gpgsign=false", ...args], { env });
  await writeText(join(dir, "README.md"), "checkout\n");
  await git("init", "-q", "-b", "main").then(() => git("add", "-A")).then(() => git("commit", "-q", "-m", "base")).then(() => git("update-ref", "refs/remotes/origin/main", "HEAD"));
  if (state === "ahead") await writeText(join(dir, "feature.txt"), "unmerged\n").then(() => git("add", "-A")).then(() => git("commit", "-q", "-m", "unmerged"));
  if (state === "dirty") await writeText(join(dir, "README.md"), "edited but not committed\n");
  return dir;
}

it.each([
  { state: "dirty" as const, why: /dirty|clean|uncommitted|干净|未提交/iu },
  { state: "ahead" as const, why: /origin\/main|ancestor|主干|祖先/iu },
])("AC1: --from-checkout 指向 $state 的检出时拒收：不打包、不停服、不动版本目录", async ({ state, why }) => {
  const w = await world();
  const run = await runUp(w, ["upgrade", "--from-checkout", await gitCheckout(w.sb, state), "--yes"]);
  expect(run.exitCode).not.toBe(OK);
  expect(outOf(run)).toMatch(why);
  expect(await untouched(w)).toEqual(UNTOUCHED);
});

it("AC1: 常驻服务仍指向旧源码检出（未托管）时 --from-checkout 拒绝升级并引导先跑 orca setup --adopt --from-checkout <路径>", async () => {
  const w = await world();
  const unit = `[Unit]\nDescription=orca-board local backend service\n\n[Service]\nType=simple\nExecStart="/usr/bin/node" "${join(w.sb.root, OLD_MARK, "apps", "server", "src", "index.ts")}"\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`;
  await writeText(w.host.serviceFile, unit);
  const run = await runUp(w, ["upgrade", "--from-checkout", await gitCheckout(w.sb, "clean"), "--yes"]);
  expect(run.exitCode).not.toBe(OK);
  expect(outOf(run)).toContain("setup --adopt --from-checkout");
  expect({ ...(await untouched(w)), unit: await readText(w.host.serviceFile) }).toEqual({ ...UNTOUCHED, unit });
});

it("AC1: InstalledReleaseMetadataSchema 接受检出版元数据（version=checkout-<shortSha>、releaseSeq=null、非空 buildId），检出版缺 buildId 或正式版缺序号都拒", () => {
  const base = { schemaVersion: 1, version: "checkout-0123456789ab", releaseSeq: null, commitSha: "c".repeat(40), target: TARGET, nodeVersion: "26.13.1", builtAt: "2026-12-19T00:00:00.000Z", buildId: "build-877-checkout" };
  const variants: readonly Record<string, unknown>[] = [base, { ...base, tag: null }, { ...base, tag: "checkout-0123456789ab" }];
  const accepted = variants.map((v) => InstalledReleaseMetadataSchema.safeParse(v)).flatMap((r) => (r.success ? [r.data] : []));
  expect(accepted[0]).toMatchObject({ version: "checkout-0123456789ab", releaseSeq: null, buildId: "build-877-checkout" });
  const noBuild = variants.flatMap((v) => [Object.fromEntries(Object.entries(v).filter(([k]) => k !== "buildId")), { ...v, buildId: "" }]);
  expect(noBuild.filter((v) => InstalledReleaseMetadataSchema.safeParse(v).success)).toEqual([]);
  expect([InstalledReleaseMetadataSchema.safeParse({ ...metadata(NEW, 10, NEW_BUILD), releaseSeq: null }).success, InstalledReleaseMetadataSchema.safeParse(metadata(NEW, 10, NEW_BUILD)).success]).toEqual([false, true]);
});

// ---------- AC2：停服前 4 项预检（任一失败都绝不停旧服务） ----------
const setUserVersion = (dbFile: string, v: number): Promise<void> => { const db = new DatabaseSync(dbFile); db.exec(`PRAGMA user_version = ${String(v)}`); db.close(); return Promise.resolve(); };
it.each([
  { label: "新版 bin/node 不可执行", rel: { brokenNode: true }, prep: (sb: Sandbox) => writeText(join(sb.root, "noop.txt"), ""), why: /node|executable|可执行/iu },
  { label: "config.toml 第 3 行写错", rel: {}, prep: (sb: Sandbox) => writeText(sb.configFile, '# owner\n[server]\nport = "not-a-number"\n'), why: /config|配置/iu },
  { label: "本地编排覆盖表写坏", rel: {}, prep: (sb: Sandbox) => writeText(join(dirname(sb.configFile), ORCHESTRATION_OVERRIDE_FILE_NAME), "roles = = broken\n"), why: /orchestration|编排|toml/iu },
  { label: "副本试跑迁移失败（user_version 999）", rel: {}, prep: (sb: Sandbox) => setUserVersion(sb.dbFile, 999), why: /migrat|sqlite|database|schema|迁移|数据库/iu },
])("AC2: 停服前预检「$label」失败时立即非 0 退出，绝不停旧服务、不移入新版本目录、线上库字节不变", async ({ rel, prep, why }) => {
  const w = await world();
  await prep(w.sb);
  const [db, dbBefore] = [w.sb.dbFile, await readFile(w.sb.dbFile)];
  const run = await runUp(w, ["upgrade", ...(await buildRelease(w.sb, rel)), "--yes"]);
  expect(run.exitCode).not.toBe(OK);
  expect(outOf(run)).not.toMatch(UNKNOWN);
  expect(outOf(run)).toMatch(why);
  expect({ ...(await untouched(w)), db: Buffer.compare(await readFile(db), dbBefore), wal: existsSync(`${db}-wal`) || existsSync(`${db}-shm`) }).toEqual({ ...UNTOUCHED, db: 0, wal: false });
});
