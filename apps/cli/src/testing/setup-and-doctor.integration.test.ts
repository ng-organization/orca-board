// #857 验收预写（AC1–AC4）：安装收据与外部包管理器检测、orca setup 七项检查 / 替身安装 / 稳定路径 / 幂等、orca setup --adopt
// [--from-checkout] 平滑接管与失败自动恢复、orca doctor 只读体检。全部经 runOrcaCli + createDefaultCliDeps 现有注入点（serviceAdapter /
// runTailscaleCommand / fetchImpl）跑在一次性沙盒里，共用桩与黑盒约定见 setup-doctor.integration-helper.ts。
import { existsSync, lstatSync } from "node:fs";
import { readdir, readFile, stat, symlink } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { parse as parseToml } from "smol-toml";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { CLI_DETAIL_I18N_KEYS, CLI_EXIT_CODES, parseSystemdEnvFile, parseSystemdUnitEnvironmentFile } from "../index.ts";
import {
  BUILD_ID, DEFAULT_RECEIPT, OLD_MARK, ROWS, SECRETS, VERSION, addDeviceRow, anomalies, calls, countRows, createWorld, disposeWorlds, fakeCommand, findCheck,
  findFiles, hasExternalVerdict, isMutatingCmd, isPass, isStartCmd, isStopCmd, listChecks, outboundUrls, parseDoc, readText, runCli, seedDatabase,
  seedInstalledService, seedInstalledShims, snapshotTree, writeText, type CliRun, type FakeHost, type Sandbox, type WorldOptions,
} from "./setup-doctor.integration-helper.ts";

afterEach(disposeWorlds);

const SETUP = ["setup", "--non-interactive", "--json"] as const;
const ADOPT = ["setup", "--adopt", "--non-interactive", "--json"] as const;
const CJK = /[一-鿿]/u;
const READ_ONLY_TS = /^(?:status|serve status) --json$/u;
const FORBIDDEN_CALL = /^(?:curl|wget|sudo) |^tailscale (?!status --json|serve status --json|version)|^(?:hc|claude|codex|agy|gitleaks) .*\b(?:install|update|upgrade|login|logout|auth|whoami)\b|install\.sh/u;
const OWNER_HOME = userInfo().homedir;
const ownerStamp = (): readonly string[] => [".local/bin/git", ".local/bin/gh", ".local/bin/orca", ".local/bin/orca-claude-statusline", ".local/share/orca-board-shims", ".claude/settings.json"].map((rel) => join(OWNER_HOME, rel)).map((p) => (existsSync(p) ? String(lstatSync(p).mtimeMs) : "absent"));
const json = async (sb: Sandbox, host: FakeHost, argv: readonly string[], env = {}): Promise<unknown> => parseDoc((await runCli(sb, host, argv, env)).stdout);
const everyCall = async (sb: Sandbox, host: FakeHost): Promise<readonly string[]> => [...(await calls(sb)), ...host.commands.map((c) => c.cmd)];
const switches = (host: FakeHost): readonly string[] => host.commands.filter((c) => isStartCmd(c.cmd) || isStopCmd(c.cmd)).map((c) => c.cmd);
const serviceEnvOf = async (unit: string): Promise<Readonly<Record<string, string>>> => {
  const envFile = parseSystemdUnitEnvironmentFile(unit) ?? "";
  return parseSystemdEnvFile(existsSync(envFile) ? await readText(envFile) : "");
};
function expectHandled(run: CliRun): void {
  expect(run.stdout.trim().length, run.stderr).toBeGreaterThan(0);
  expect(`${run.stdout}${run.stderr}`).not.toContain(CLI_DETAIL_I18N_KEYS.UNKNOWN_COMMAND);
  expect(run.stderr).not.toMatch(/INTERNAL_ERROR/u);
}

// ---------- AC1：安装收据与外部包管理器检测 ----------
const ReceiptSchema = z.looseObject({ installMethod: z.enum(["official-script", "adopt", "checkout", "external-pm"]), version: z.string().min(1), releaseSeq: z.number().int().positive().nullable(), buildId: z.string().min(1), installedAt: z.iso.datetime() });

it("AC1: orca doctor --json 读出收据的安装方式、版本、releaseSeq 与 buildId，收据项通过且不判外部托管", async () => {
  const { sb, host } = await createWorld();
  const doc = await json(sb, host, ["doctor", "--json"]);
  const text = JSON.stringify(doc);
  for (const value of ["official-script", VERSION, BUILD_ID]) expect(text).toContain(value);
  expect(text).toMatch(/"releaseSeq":\s*9\b/u);
  expect(hasExternalVerdict(doc), text).toBe(false);
  expect(isPass((findCheck(doc, /receipt/iu) ?? findCheck(doc, /install/iu))?.status ?? "missing"), text).toBe(true);
});

it("AC1: 收据不合 schema 时 orca doctor --json 标出收据异常", async () => {
  const { sb, host } = await createWorld({ receipt: { installMethod: "bogus", version: 3 } });
  const doc = await json(sb, host, ["doctor", "--json"]);
  expect(anomalies(doc).some((c) => /receipt|install/iu.test(c.text)), JSON.stringify(doc)).toBe(true);
});

it("AC1: 收据标为 external-pm 时 orca doctor 的 JSON 与中英文本都明确判为外部包管理器托管", async () => {
  const { sb, host } = await createWorld({ receipt: { ...DEFAULT_RECEIPT, installMethod: "external-pm" } });
  expect(hasExternalVerdict(await json(sb, host, ["doctor", "--json"]))).toBe(true);
  expect((await runCli(sb, host, ["doctor"])).stdout).toMatch(/external|package manager/iu);
  expect((await runCli(sb, host, ["doctor"], { ORCA_LANG: "zh-CN" })).stdout).toMatch(/外部|包管理/u);
});

it.each([
  { label: "Nix", root: "/nix/store/0000000000000000000000000000000a-orca-board-0.9.0" },
  { label: "Homebrew", root: "/home/linuxbrew/.linuxbrew/Cellar/orca-board/0.9.0/libexec" },
  { label: "系统包目录", root: "/usr/lib/orca-board" },
])("AC1: 安装根与可执行路径落在 $label 下时 orca doctor --json 判为外部包管理器托管", async ({ root }) => {
  const { sb, host } = await createWorld({ managed: false, execPath: `${root}/bin/node` });
  expect(hasExternalVerdict(await json(sb, host, ["doctor", "--json"], { ORCA_INSTALL_ROOT: root }))).toBe(true);
});

// ---------- AC2：orca setup 七项检查、替身安装、稳定路径与幂等 ----------
it.each([["setup", "zh-CN"], ["setup", "en"], ["doctor", "zh-CN"], ["doctor", "en"]] as const)("AC2/AC4: orca %s --help（%s）双语说明参数并退出 0", async (cmd, lang) => {
  const { sb, host } = await createWorld({ managed: false, db: false });
  const run = await runCli(sb, host, [cmd, "--help"], { ORCA_LANG: lang });
  expect(run.exitCode, run.stderr).toBe(CLI_EXIT_CODES.OK);
  const flags = cmd === "setup" ? ["--non-interactive", "--json", "--adopt", "--from-checkout"] : ["--json"];
  expect(flags.filter((f) => !run.stdout.includes(f))).toEqual([]);
  expect(CJK.test(run.stdout)).toBe(lang === "zh-CN");
  expect(host.commands.filter((c) => isMutatingCmd(c.cmd))).toEqual([]);
});

it.each([
  { hc: null, pass: false, mentions: "0.1.23" },
  { hc: "0.1.22", pass: false, mentions: "0.1.22" },
  { hc: "0.1.23", pass: true, mentions: "0.1.23" },
])("AC2: hc=$hc 时 setup 的 hc 检查 pass=$pass，缺失 / 过旧给出 0.1.23 升级命令且绝不代跑在线安装脚本、不外联", async ({ hc, pass, mentions }) => {
  const { sb, host } = await createWorld({ hc });
  const doc = await json(sb, host, SETUP);
  const check = findCheck(doc, /^(?:hc|herdr)|hc[_-]?version|herdr[_-]?core/iu);
  expect(check, JSON.stringify(doc)).toBeDefined();
  expect({ pass: isPass(check?.status ?? ""), mentions: check?.text.includes(mentions), hint: pass || /0\.1\.23[\s\S]*(?:install|update|upgrade|安装|升级)|(?:install|update|upgrade|安装|升级)[\s\S]*0\.1\.23/iu.test(check?.text ?? "") }).toEqual({ pass, mentions: true, hint: true });
  expect((await everyCall(sb, host)).filter((c) => FORBIDDEN_CALL.test(c))).toEqual([]);
  expect(outboundUrls).toEqual([]);
});

it.each([
  { ai: [], label: "零家：不通过并提示", want: { notPass: true } },
  { ai: ["claude"], label: "一家：单家提醒但不算失败", want: { failLike: false, advisory: true } },
  { ai: ["claude", "codex"], label: "两家：通过", want: { notPass: false } },
])("AC2: 装了 $ai 时 AI 命令检查（$label），且绝不调用 auth / login 查登录、不外联", async ({ ai, want }) => {
  const { sb, host } = await createWorld({ ai });
  const doc = await json(sb, host, SETUP);
  const check = findCheck(doc, /\bai\b|ai[_-]|provider|agent/iu);
  expect(check, JSON.stringify(doc)).toBeDefined();
  const status = check?.status ?? "";
  const advisory = !isPass(status) || /"(?:hint|hints|warning|warnings|notice|reminder|advice|fix|note)"\s*:\s*(?:"[^"]+"|\[\s*")/u.test(check?.text ?? "");
  expect({ notPass: !isPass(status), failLike: /^(?:fail|failed|error|missing)$/iu.test(status), advisory }, check?.text).toMatchObject(want);
  expect(ai.filter((name) => check?.text.includes(name) !== true)).toEqual([]);
  expect((await everyCall(sb, host)).filter((c) => FORBIDDEN_CALL.test(c))).toEqual([]);
  expect(outboundUrls).toEqual([]);
});

const ConfigSchema = z.looseObject({ herdr: z.looseObject({ bin: z.string(), reconnect_initial_ms: z.number() }), tailscale: z.looseObject({ bin: z.string() }) });

it("AC2: setup 从版本目录快照装好 git/gh 替身与受保护 gitleaks（都在 ORCA_HOME 下、绑定替身自带运行时 <shimsDir>/runtime/node：由版本包 bin/node 放入的独立可执行文件，不借 versions/ 也不借 current/bin/node），稳定路径写进 config.toml 不覆盖手写项，重跑幂等且不改坏收据", async () => {
  const { sb, host } = await createWorld({ hc: null });
  await symlink(await fakeCommand(sb, "hc", 'echo "hc 0.1.23"', join(sb.root, "opt", "herdr-0.1.23", "bin")), join(sb.fakeBin, "hc"));
  const handTailscale = await fakeCommand(sb, "tailscale", "exit 0", join(sb.root, "hand-picked"));
  await writeText(sb.configFile, `# owner note: keep me\n[herdr]\nreconnect_initial_ms = 700\n\n[tailscale]\nbin = "${handTailscale}"\n`);
  const before = ownerStamp();
  const first = await runCli(sb, host, SETUP);
  expectHandled(first);
  const shimNode = join(sb.shimsDir, "runtime", "node");
  for (const shim of [join(sb.binDir, "git"), join(sb.binDir, "gh")]) {
    const text = await readText(shim);
    expect({ digest: /ORCA_BOARD_SHIM_DIGEST='[0-9a-f]{64}'/u.test(text), node: text.includes(`'${shimNode}'`), current: text.includes(sb.currentNode), versions: text.includes(`${sb.installRoot}/versions/`), owner: text.includes(join(OWNER_HOME, ".local")) }, text).toEqual({ digest: true, node: true, current: false, versions: false, owner: false });
    expect((/^exec\s+'[^']+'\s+'([^']+\.mjs)'/mu.exec(text)?.[1] ?? "").startsWith(`${sb.shimsDir}/`), text).toBe(true);
    expect((await stat(shim)).mode & 0o111).not.toBe(0);
  }
  const runtime = existsSync(shimNode) ? lstatSync(shimNode) : null;
  expect({ file: runtime?.isFile() === true, exec: ((runtime?.mode ?? 0) & 0o111) !== 0, same: runtime !== null && (await readFile(shimNode)).equals(await readFile(join(sb.versionDir, "bin", "node"))) }).toEqual({ file: true, exec: true, same: true });
  expect((await stat(join(sb.shimsDir, "bin", "gitleaks"))).mode & 0o111).not.toBe(0);
  expect([join(sb.home, ".local", "bin", "git"), join(sb.home, ".local", "share", "orca-board-shims")].filter((p) => existsSync(p))).toEqual([]);
  const written = await readText(sb.configFile);
  const config = ConfigSchema.parse(parseToml(written));
  expect({ hc: config.herdr.bin, kept: config.herdr.reconnect_initial_ms, ts: config.tailscale.bin, note: written.includes("# owner note: keep me"), resolved: written.includes("herdr-0.1.23") }).toEqual({ hc: join(sb.fakeBin, "hc"), kept: 700, ts: handTailscale, note: true, resolved: false });
  const shim = await readText(join(sb.binDir, "git"));
  const second = await runCli(sb, host, SETUP);
  expect(second.exitCode).toBe(first.exitCode);
  expect(await readText(sb.configFile)).toBe(written);
  expect(await readText(join(sb.binDir, "git"))).toBe(shim);
  expect(ReceiptSchema.parse(parseJson(await readText(sb.receiptFile), z.unknown()))).toMatchObject(DEFAULT_RECEIPT);
  expect((await readdir(sb.installRoot)).filter((n) => /tmp|\.partial|~$/iu.test(n))).toEqual([]);
  expect(ownerStamp()).toEqual(before);
  expect(outboundUrls).toEqual([]);
});

it("AC2: Linux 下 loginctl --no-ask-password enable-linger（≤3 秒）被拒时生成含 linger 与 tailscale set --operator 的明文 sudo 脚本并给出路径，绝不自己调 sudo", async () => {
  const { sb, host } = await createWorld({ platform: "linux" });
  const run = await runCli(sb, host, SETUP);
  const linger = host.commands.filter((c) => /^loginctl .*enable-linger/u.test(c.cmd));
  expect([...linger.map((c) => c.cmd), ...(await calls(sb))].some((c) => /^loginctl .*enable-linger/u.test(c) && c.includes("--no-ask-password")), run.stdout).toBe(true);
  expect(linger.every((c) => c.timeoutMs > 0 && c.timeoutMs <= 3_000)).toBe(true);
  const scripts = await findFiles(sb.root, (p, content) => p !== sb.callLog && !p.startsWith(`${sb.fakeBin}/`) && /loginctl\s+enable-linger/u.test(content) && /tailscale\s+set\s+--operator[= ]\S+/u.test(content));
  expect(scripts.some((p) => run.stdout.includes(p)), `${scripts.join("\n")}\n${run.stdout}`).toBe(true);
  expect((await everyCall(sb, host)).filter((c) => /^sudo\b|^tailscale set\b/u.test(c))).toEqual([]);
  expect(host.tailscaleCalls.filter((c) => !READ_ONLY_TS.test(c))).toEqual([]);
});

it.each(["en", "zh-CN"])("AC2: macOS 下 setup（%s）提前提示系统「后台项目」会显示 Node.js Foundation", async (lang) => {
  const { sb, host } = await createWorld({ platform: "darwin" });
  const run = await runCli(sb, host, ["setup", "--non-interactive"], { ORCA_LANG: lang });
  expect(`${run.stdout}${run.stderr}`).toContain("Node.js Foundation");
});

it.each([{ label: "setup", argv: SETUP }, { label: "service install", argv: ["service", "install"] }])("AC2: orca $label 写出的服务环境 PATH 不含 <install_root>/versions/，ExecStart 走未解析的 current/bin/node", async ({ argv }) => {
  const { sb, host } = await createWorld({ platform: "linux", execPath: (box) => join(box.versionDir, "bin", "node") });
  const run = await runCli(sb, host, argv, { PATH: `${join(sb.versionDir, "bin")}:${sb.env["PATH"] ?? ""}` });
  expect(existsSync(host.serviceFile), `${run.stdout}\n${run.stderr}`).toBe(true);
  const unit = await readText(host.serviceFile);
  expect({ node: unit.includes(sb.currentNode), entry: unit.includes(sb.serverEntry), versions: unit.includes(`${sb.installRoot}/versions/`) }).toEqual({ node: true, entry: true, versions: false });
  const env = await serviceEnvOf(unit);
  expect({ path: /\/versions\//u.test(env["PATH"] ?? "/versions/"), root: env["ORCA_INSTALL_ROOT"], dist: "ORCA_BOARD_DIST_DIR" in env }).toEqual({ path: false, root: sb.installRoot, dist: false });
});

it.each([{ lang: "en", ct: /certificate transparency|transparency log/iu }, { lang: "zh-CN", ct: /证书透明/u }])("AC2: Tailscale 未开 HTTPS 时 setup（$lang）只做只读核查、绝不执行 tailscale serve，提醒证书透明日志并给出 orca pair 指引", async ({ lang, ct }) => {
  const { sb, host } = await createWorld({ tailscale: { https: false } });
  const run = await runCli(sb, host, ["setup", "--non-interactive"], { ORCA_LANG: lang });
  expect(`${run.stdout}${run.stderr}`).toMatch(ct);
  expect(`${run.stdout}${run.stderr}`).toContain("orca pair");
  expect(host.tailscaleCalls.filter((c) => !READ_ONLY_TS.test(c))).toEqual([]);
  expect((await calls(sb)).filter((c) => c.startsWith("tailscale ") && FORBIDDEN_CALL.test(c))).toEqual([]);
});

// ---------- AC3：orca setup --adopt [--from-checkout] ----------
interface OldService { readonly unitText: string; readonly custom: Readonly<Record<string, string>>; readonly dbFile: string }
async function seedOldService(sb: Sandbox, host: FakeHost, userVersion = 17): Promise<OldService> {
  const checkout = join(sb.root, OLD_MARK);
  const at = (name: string): string => join(sb.root, name);
  const custom = { ORCA_PORT: sb.env["ORCA_PORT"] ?? "", ORCA_DATA_DIR: at("custom-data"), ORCA_STATE_DIR: at("custom-state"), ORCA_LOG_DIR: at("custom-logs"), XDG_CONFIG_HOME: at("xdg-config"), XDG_DATA_HOME: at("xdg-data"), XDG_STATE_HOME: at("xdg-state"), ORCA_HC_BIN: join(sb.fakeBin, "hc"), ORCA_TAILSCALE_BIN: join(sb.fakeBin, "tailscale"), HC_SESSION: "orca-verify-857" };
  const envFile = join(custom.ORCA_STATE_DIR, "orca-board-source.env");
  const env = { HOME: sb.home, PATH: "/usr/bin:/bin", ORCA_SERVICE_MODE: "1", ORCA_HOME: sb.orcaHome, ...custom, ORCA_BOARD_DIST_DIR: join(checkout, "apps", "board", "dist") };
  await writeText(envFile, `${Object.entries(env).map(([k, v]) => `${k}="${v}"`).join("\n")}\n`, 0o600);
  await writeText(join(checkout, "apps", "server", "src", "index.ts"), "export {};\n");
  const unitText = `[Unit]\nDescription=orca-board local backend service\n\n[Service]\nType=simple\nEnvironmentFile=${envFile}\nExecStart="/usr/bin/node" "${join(checkout, "apps", "server", "src", "index.ts")}"\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`;
  await writeText(host.serviceFile, unitText);
  await seedDatabase(join(custom.ORCA_DATA_DIR, "orca-board.sqlite"), userVersion);
  return { unitText, custom, dbFile: join(custom.ORCA_DATA_DIR, "orca-board.sqlite") };
}
const AdoptReceiptSchema = z.looseObject({ installMethod: z.enum(["official-script", "adopt", "checkout", "external-pm"]), previousServiceBackup: z.string().min(1), previousBackupPath: z.string().min(1) });

it("AC3: --adopt 原样备份旧服务文件、带走自定义环境变量并原地重写指向 current，切换前 0600 备份库，核对 /health.buildId 与行数后把两份备份记入收据", async () => {
  const { sb, host } = await createWorld({ running: true, db: false });
  const old = await seedOldService(sb, host);
  const run = await runCli(sb, host, ADOPT);
  expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(CLI_EXIT_CODES.OK);
  const backupRoots = [old.custom["ORCA_STATE_DIR"] ?? "", sb.stateDir].map((d) => `${join(d, "adopt-backup")}/`);
  const unitBackups = await findFiles(sb.root, (p, content) => p.includes("/adopt-backup/") && content === old.unitText);
  expect(unitBackups.length > 0 && unitBackups.every((p) => backupRoots.some((d) => p.startsWith(d))), unitBackups.join("\n")).toBe(true);
  const unit = await readText(host.serviceFile);
  expect({ node: unit.includes(sb.currentNode), entry: unit.includes(sb.serverEntry), versions: unit.includes(`${sb.installRoot}/versions/`), old: unit.includes(OLD_MARK) }).toEqual({ node: true, entry: true, versions: false, old: false });
  const env = await serviceEnvOf(unit);
  expect(env).toMatchObject({ ...old.custom, ORCA_INSTALL_ROOT: sb.installRoot });
  expect({ dist: "ORCA_BOARD_DIST_DIR" in env, versions: /\/versions\//u.test(env["PATH"] ?? "") }).toEqual({ dist: false, versions: false });
  const backupsDir = join(old.custom["ORCA_DATA_DIR"] ?? "", "backups");
  const dbBackups = (await readdir(backupsDir)).filter((n) => /^upgrade-before-adopt-.+\.sqlite$/u.test(n)).map((n) => join(backupsDir, n));
  expect(dbBackups).toHaveLength(1);
  expect({ mode: (await stat(dbBackups[0] ?? "")).mode & 0o777, backupRows: countRows(dbBackups[0] ?? ""), liveRows: countRows(old.dbFile) }).toEqual({ mode: 0o600, backupRows: ROWS, liveRows: ROWS });
  expect(host.up && (await host.unitKind()) === "new" && host.healthHits.includes("/health")).toBe(true);
  const receipt = parseJson(await readText(sb.receiptFile), AdoptReceiptSchema);
  expect(unitBackups.some((p) => p === receipt.previousServiceBackup || p.startsWith(`${receipt.previousServiceBackup}/`))).toBe(true);
  expect(receipt.previousBackupPath).toBe(dbBackups[0]);
});

it("AC3: 未传 --from-checkout 且库 user_version 高于目标版本时拒绝切换、提示改用 --adopt --from-checkout，旧服务原封不动", async () => {
  const { sb, host } = await createWorld({ running: true, db: false });
  const old = await seedOldService(sb, host, 999);
  const run = await runCli(sb, host, ADOPT);
  expectHandled(run);
  expect({ ok: run.exitCode === CLI_EXIT_CODES.OK, hint: `${run.stdout}${run.stderr}`.includes("--from-checkout"), unit: await readText(host.serviceFile), switched: switches(host), kind: await host.unitKind() }).toEqual({ ok: false, hint: true, unit: old.unitText, switched: [], kind: "old" });
});

it("AC3: 切换后核对失败（/health.buildId 为空、库被新服务改动）时先彻底停掉新服务并等进程退出，再恢复原服务文件与备份库、拉起原服务", async () => {
  let liveDb = "";
  const { sb, host } = await createWorld({ running: true, db: false, newBuildId: "", stopPolls: 3, onStartNew: () => { addDeviceRow(liveDb); } });
  const old = await seedOldService(sb, host);
  liveDb = old.dbFile;
  const run = await runCli(sb, host, ADOPT);
  expectHandled(run);
  expect(run.exitCode).not.toBe(CLI_EXIT_CODES.OK);
  const newStart = host.commands.findIndex((c) => isStartCmd(c.cmd) && c.unit === "new");
  expect(newStart, host.commands.map((c) => `${c.unit} ${c.cmd}`).join("\n")).toBeGreaterThanOrEqual(0);
  const after = host.commands.slice(newStart + 1);
  expect({ stoppedNew: after.some((c) => isStopCmd(c.cmd) && c.unit === "new"), newAliveAtRestore: after.find((c) => c.unit === "old")?.newPidAlive, restartedOld: after.some((c) => isStartCmd(c.cmd) && c.unit === "old") }).toEqual({ stoppedNew: true, newAliveAtRestore: false, restartedOld: true });
  expect({ unit: await readText(host.serviceFile), up: host.up, kind: await host.unitKind(), rows: countRows(old.dbFile) }).toEqual({ unit: old.unitText, up: true, kind: "old", rows: ROWS });
});

it("AC3: --adopt --from-checkout 指向不是 git 检出的目录时拒绝，旧服务、库与版本目录都原封不动", async () => {
  const { sb, host } = await createWorld({ running: true, db: false });
  const old = await seedOldService(sb, host);
  await writeText(join(sb.root, "not-a-checkout", "README.md"), "not a repo\n");
  const run = await runCli(sb, host, ["setup", "--adopt", "--from-checkout", join(sb.root, "not-a-checkout"), "--non-interactive", "--json"]);
  expectHandled(run);
  expect(`${run.stdout}${run.stderr}`).toMatch(/git|clean|origin\/main|checkout|检出|干净/iu);
  expect({ ok: run.exitCode === CLI_EXIT_CODES.OK, unit: await readText(host.serviceFile), switched: switches(host), rows: countRows(old.dbFile), versions: await readdir(join(sb.installRoot, "versions")) }).toEqual({ ok: false, unit: old.unitText, switched: [], rows: ROWS, versions: [VERSION] });
});

// ---------- AC4：orca doctor 只读体检 ----------
interface DoctorOptions extends WorldOptions { readonly shimNode?: (sb: Sandbox) => string; readonly upgradeState?: boolean; readonly configText?: string }
async function doctorWorld(opts: DoctorOptions = {}): Promise<{ readonly sb: Sandbox; readonly host: FakeHost }> {
  const { sb, host } = await createWorld({ running: true, runningBuildId: BUILD_ID, ...opts });
  await seedInstalledShims(sb, opts.shimNode?.(sb) ?? sb.currentNode);
  await seedInstalledService(sb);
  await seedDatabase(join(sb.backupsDir, "migration-v16-2026-12-01T00-00-00-000Z.sqlite"), 16);
  await seedDatabase(join(sb.backupsDir, "upgrade-before-0.8.0-2026-12-02T00-00-00-000Z.sqlite"));
  await writeText(sb.configFile, opts.configText ?? `[herdr]\nbin = "${join(sb.fakeBin, "hc")}"\n`);
  if (opts.upgradeState === true) await writeText(join(sb.stateDir, "upgrade-state.json"), `${JSON.stringify({ phase: "switching", fromVersion: "0.8.0", toVersion: VERSION })}\n`);
  return { sb, host };
}
const doctorDoc = async (opts: DoctorOptions = {}): Promise<unknown> => { const { sb, host } = await doctorWorld(opts); return json(sb, host, ["doctor", "--json"]); };

it.each([{ label: "--json", flags: ["--json"] }, { label: "（文本输出）", flags: [] }])("AC4: orca doctor $label 零写入（整棵沙盒快照不变）、零外联、只跑只读查询", async ({ flags }) => {
  const { sb, host } = await doctorWorld();
  const tree = async (): Promise<readonly (readonly [string, string])[]> => [...(await snapshotTree(sb.root))].filter(([rel]) => rel !== "calls.log");
  const before = await tree();
  expectHandled(await runCli(sb, host, ["doctor", ...flags]));
  expect(await tree()).toEqual(before);
  expect({ writes: host.writes, mutating: host.commands.filter((c) => isMutatingCmd(c.cmd)).map((c) => c.cmd), ts: host.tailscaleCalls.filter((c) => !READ_ONLY_TS.test(c)), forbidden: (await calls(sb)).filter((c) => FORBIDDEN_CALL.test(c)), outbound: outboundUrls }).toEqual({ writes: [], mutating: [], ts: [], forbidden: [], outbound: [] });
});

it("AC4: orca doctor --json 覆盖六大项（安装与收据、配置与默认编排表、hc 与替身、服务与 /health、SQLite 与备份、Tailscale）", async () => {
  const doc = await doctorDoc();
  const text = JSON.stringify(doc);
  const areas = [/receipt/iu, /config/iu, /orchestration|default.?tables?|编排/iu, /\bhc\b|herdr/iu, /shim/iu, /gitleaks/iu, /service/iu, /health/iu, /sqlite|database/iu, /backup/iu, /tailscale/iu];
  expect(areas.filter((re) => !re.test(text)).map(String)).toEqual([]);
  expect(listChecks(doc).length).toBeGreaterThanOrEqual(6);
});

it.each([
  { label: "残局 upgrade-state.json（指向 --resume / --rollback）", opts: { upgradeState: true }, hit: /upgrade-state|upgradeState|--resume|--rollback/u, also: /./u },
  { label: "替身误绑 <install_root>/versions/ 下的 node", opts: { shimNode: (sb: Sandbox) => join(sb.versionDir, "bin", "node") }, hit: /versions/u, also: /shim|leak|替身/iu },
  { label: "config.toml 第 3 行写错（报出行号）", opts: { configText: '# owner config\n[server]\nport = "not-a-number"\n' }, hit: /config/iu, also: /\b3\b/u },
])("AC4: $label 时 orca doctor --json 标出对应异常", async ({ opts, hit, also }) => {
  const doc = await doctorDoc(opts);
  expect(anomalies(doc).some((c) => hit.test(`${c.id} ${c.text}`) && also.test(`${c.id} ${c.text}`)), JSON.stringify(anomalies(doc))).toBe(true);
});

it("AC4: /health.buildId 与收据 buildId 不一致时 doctor 多出一项构建号异常，一致时没有", async () => {
  const matched = anomalies(await doctorDoc());
  const stale = anomalies(await doctorDoc({ runningBuildId: "build-857-stale" }));
  const matchedIds = new Set(matched.map((c) => c.id));
  expect(stale.filter((c) => !matchedIds.has(c.id) || c.text.includes("build-857-stale")).some((c) => /build/iu.test(c.text)), JSON.stringify(stale)).toBe(true);
  expect(matched.some((c) => c.text.includes("build-857-stale"))).toBe(false);
});

it("AC4: doctor 报告 SQLite 可读，并给出 migration-v* 与 upgrade-before-* 两类备份概况", async () => {
  const doc = await doctorDoc();
  const text = JSON.stringify(doc);
  expect({ migration: /migration/iu.test(text), upgradeBefore: /upgrade.?before/iu.test(text), db: isPass(findCheck(doc, /sqlite|database|\bdb\b/iu)?.status ?? "missing") }).toEqual({ migration: true, upgradeBefore: true, db: true });
});

it("AC4: doctor 的 Tailscale 部分（JSON 与文本）不泄露真实 ts.net 域名与家目录绝对路径", async () => {
  const { sb, host } = await doctorWorld({ tailscale: { https: true, serveFails: true } });
  for (const flags of [["--json"], []]) {
    const run = await runCli(sb, host, ["doctor", ...flags]);
    expectHandled(run);
    expect(`${run.stdout}${run.stderr}`).toMatch(/tailscale/iu);
    expect([SECRETS.host, SECRETS.tailnet, SECRETS.ownerHome].filter((s) => `${run.stdout}${run.stderr}`.includes(s))).toEqual([]);
  }
  const tailscaleChecks = listChecks(await json(sb, host, ["doctor", "--json"])).filter((c) => /tailscale/iu.test(c.id));
  expect({ any: tailscaleChecks.length > 0, leaksHome: tailscaleChecks.filter((c) => c.text.includes(sb.home)).length }).toEqual({ any: true, leaksHome: 0 });
});
