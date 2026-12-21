// #877 验收预写（AC4 卸载 + AC1 残局提示 + AC3 退回 --adopt 安装）：orca uninstall [--purge] [--yes] 按端口精准撤回 tailscale serve、任何参数下
// 绝不碰防泄露替身与私人词文件；任意 orca 命令遇到残留 upgrade-state.json 时向 stderr 打双语恢复指引；来自 orca setup --adopt 的安装执行
// orca upgrade --rollback --yes 时原样还原原服务文件与 EnvironmentFile。全部经 runOrcaCli + createDefaultCliDeps 跑在 setup-doctor.integration-helper.ts
// 的一次性沙盒里，绝不碰交办人真实目录、服务、替身或 Tailscale。对实现只做这几条黑盒口径约定（其余一概不锁）：
// 1. `tailscale serve status --json` 按真实 ServeConfig 形状作答（Web["<host>:<port>"].Handlers[<path>].Proxy）；读它走 runTailscaleCommand 或
//    serviceAdapter.runCommand 都行，撤回命令 `tailscale serve --https=<port> [--set-path=<path>] off` 走 serviceAdapter.runCommand（落到沙盒假 tailscale
//    并记账）或扩展后的 runTailscaleCommand 都行；未带 --set-path 视为 "/"。
// 2. 测试里 stdin 不是 TTY，即「非交互」；默认卸载也传 --yes。保留清单要在输出里写出 <binDir>/git、<binDir>/gh、<shimsDir> 的完整路径与
//    gitleaks-private.toml、owner-quote-exclude.txt 两个文件名。
// 3. 默认模式删 <install_root>（删光或只剩空目录都算）与 <binDir>/orca，保留 config.toml、owner-credential.json、库、备份与日志；--purge --yes
//    再删配置、凭证、库、备份、日志与状态文件，但 configDir 下的 gitleaks-private.toml / owner-quote-exclude.txt 与全部替身原样保留。
// 4. git / gh 替身绑替身自带运行时 <shimsDir>/runtime/node（随替身目录独立存活）；任何卸载模式删空 <install_root> 后它都必须仍是可执行的普通文件，替身照常可用。
import { execFile } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { resolveRuntimePaths } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import {
  CLI_EXIT_CODES, createDefaultCliDeps, parseSystemdUnitEnvironmentFile, resolveServiceFiles, resolveServiceIdentity, runOrcaCli, type TailscaleCommandRunner,
} from "../index.ts";
import {
  OLD_MARK, ROWS, SECRETS, VERSION, addDeviceRow, calls, countRows, createWorld, disposeWorlds, fakeCommand, findFiles, isStartCmd, isStopCmd, parseDoc, readText, runCli,
  seedDatabase, seedInstalledService, seedInstalledShims, snapshotTree, writeText, type CliRun, type FakeHost, type Sandbox,
} from "../testing/setup-doctor.integration-helper.ts";

afterEach(disposeWorlds);

const OK = CLI_EXIT_CODES.OK;
const DNS = `${SECRETS.host}.${SECRETS.tailnet}`;
const OWNER_HOME = userInfo().homedir;
const outOf = (run: CliRun): string => `${run.stdout}\n${run.stderr}`;
const execFileP = promisify(execFile);
const shimNodeOf = (sb: Sandbox): string => join(sb.shimsDir, "runtime", "node");
/** 替身运行时是否完全可用：git / gh 替身 exec 的 node 都是 <shimsDir>/runtime/node，它是独立可执行的普通文件（非软链）且真能跑起来。 */
async function shimRuntime(sb: Sandbox): Promise<Record<string, unknown>> {
  const bound = (await Promise.all(["git", "gh"].map((s) => readText(join(sb.binDir, s))))).map((t) => /^exec\s+'([^']+)'\s+'[^']+\.mjs'/mu.exec(t)?.[1] ?? "unbound");
  const info = existsSync(shimNodeOf(sb)) ? lstatSync(shimNodeOf(sb)) : null;
  const runs = info === null ? "missing" : await execFileP(shimNodeOf(sb), ["--version"]).then((r) => r.stdout.trim(), (err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`);
  return { bound: [...new Set(bound)], file: info?.isFile() === true, exec: ((info?.mode ?? 0) & 0o111) !== 0, runs };
}
const RUNTIME_OK = (sb: Sandbox): Record<string, unknown> => ({ bound: [shimNodeOf(sb)], file: true, exec: true, runs: "v26.13.1" });
const ownerStamp = (): readonly string[] => [".local/bin/git", ".local/bin/gh", ".local/bin/orca", ".local/share/orca-board-shims"].map((rel) => join(OWNER_HOME, rel)).map((p) => (existsSync(p) ? String(lstatSync(p).mtimeMs) : "absent"));
/** 本服务端口挂在 443 的 "/" 与 8443 的 "/"（localhost 写法）；443 的 /grafana、指向局域网同端口的 10000 都不是本服务，必须不动。 */
const serveStatus = (port: string): string => JSON.stringify({
  TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true }, "10000": { HTTPS: true } },
  Web: {
    [`${DNS}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` }, "/grafana": { Proxy: "http://127.0.0.1:3001" } } },
    [`${DNS}:8443`]: { Handlers: { "/": { Proxy: `http://localhost:${port}` } } },
    [`${DNS}:10000`]: { Handlers: { "/": { Proxy: `http://192.168.7.7:${port}` } } },
  },
});

interface UninstallWorld { readonly sb: Sandbox; readonly host: FakeHost; readonly tsCalls: string[]; readonly guarded: readonly string[]; readonly data: readonly string[]; readonly envFile: string }
/** 托管安装 + 跑着的托管常驻服务 + 绑 <shimsDir>/runtime/node（可执行桩，落在受保护的 shimsDir 快照内）的替身 + 配置 / 凭证 / 库 / 备份 / 日志 / 状态缓存 + configDir 下的私人词文件 + 三处 tailscale serve 挂载。 */
async function uninstallWorld(): Promise<UninstallWorld> {
  const { sb, host } = await createWorld({ running: true, tailscale: { https: true } });
  await seedInstalledService(sb).then(() => writeText(shimNodeOf(sb), "#!/bin/sh\necho v26.13.1\n", 0o755)).then(() => seedInstalledShims(sb, shimNodeOf(sb)));
  const rt = resolveRuntimePaths({ env: sb.env, homeDir: sb.home });
  const privateWords = [join(rt.configDir, "gitleaks-private.toml"), join(rt.configDir, "owner-quote-exclude.txt")];
  for (const p of privateWords) await writeText(p, "# owner private words\n", 0o600);
  const [log, backup, cache] = [join(rt.logDir, "server.log"), join(sb.backupsDir, "upgrade-before-0.8.0-2026-12-02T00-00-00-000Z.sqlite"), join(sb.stateDir, "tailscale-host-cache.json")];
  await writeText(sb.configFile, `[herdr]\nbin = "${join(sb.fakeBin, "hc")}"\n`).then(() => writeText(rt.credentialsFile, "{}\n", 0o600)).then(() => writeText(log, "log\n"));
  await seedDatabase(backup).then(() => writeText(cache, "{}\n", 0o600)).then(() => writeText(join(sb.root, "serve.json"), serveStatus(sb.env["ORCA_PORT"] ?? "")));
  await fakeCommand(sb, "tailscale", `case "$1 $2" in "status --json") cat '${join(sb.root, "ts-status.json")}' ;; "serve status") cat '${join(sb.root, "serve.json")}' ;; "version "*) echo 1.80.0 ;; esac`);
  const guarded = [...privateWords, join(sb.binDir, "git"), join(sb.binDir, "gh"), sb.shimsDir, join(sb.home, ".config", "orca-board", "gitleaks-private.toml")];
  return { sb, host, tsCalls: [], guarded, data: [sb.configFile, rt.credentialsFile, sb.dbFile, backup, log], envFile: parseSystemdUnitEnvironmentFile(await readText(host.serviceFile)) ?? "" };
}

async function runUn(u: UninstallWorld, argv: readonly string[]): Promise<CliRun> {
  const [out, serve] = [{ stdout: "", stderr: "" }, await readText(join(u.sb.root, "serve.json"))];
  const runTailscaleCommand: TailscaleCommandRunner = (args) => {
    u.tsCalls.push(args.join(" "));
    return args.join(" ") === "serve status --json" ? Promise.resolve({ ok: true as const, stdout: serve }) : u.host.tailscaleRunner(args);
  };
  const deps = createDefaultCliDeps({
    env: u.sb.env, homeDir: u.sb.home, realHomeDir: u.sb.home, cwd: u.sb.root, writeStdout: (t) => { out.stdout += t; }, writeStderr: (t) => { out.stderr += t; },
    serviceAdapter: u.host.adapter, runTailscaleCommand, fetchImpl: (request) => globalThis.fetch(request),
  });
  return { exitCode: await runOrcaCli(argv, deps), ...out };
}

/** 受保护路径的指纹：文件记内容 + mtime + 权限，目录记整棵快照。 */
async function stamp(paths: readonly string[]): Promise<readonly string[]> {
  const out: string[] = [];
  for (const p of paths) {
    const info = existsSync(p) ? await stat(p) : null;
    out.push(info === null ? `${p}:missing` : info.isDirectory() ? `${p}:${JSON.stringify([...(await snapshotTree(p))])}` : `${p}:${await readText(p)}:${String(info.mtimeMs)}:${String(info.mode)}`);
  }
  return out;
}

async function tailscaleCalls(u: UninstallWorld): Promise<readonly string[]> {
  const strip = (c: string): string => c.slice("tailscale ".length);
  return [...u.tsCalls, ...(await calls(u.sb)).filter((c) => c.startsWith("tailscale ")).map(strip), ...u.host.commands.map((c) => c.cmd).filter((c) => c.startsWith("tailscale ")).map(strip)];
}
const offTargets = (cmds: readonly string[]): readonly string[] => [...new Set(cmds.filter((c) => /\boff\b/u.test(c)).map((c) => `${/--https[= ](\d+)/u.exec(c)?.[1] ?? "?"} ${/--set-path[= ](\S+)/u.exec(c)?.[1] ?? "/"}`))].sort();
const installLeft = async (sb: Sandbox): Promise<readonly string[]> => (existsSync(sb.installRoot) ? readdir(sb.installRoot) : []);

// ---------- AC4：orca uninstall ----------
it.each(["en", "zh-CN"])("AC4: orca uninstall --help（%s）说明 --purge / --yes 并退出 0，不停服、不删任何东西", async (lang) => {
  const { sb, host } = await createWorld({ running: true });
  const run = await runCli(sb, host, ["uninstall", "--help"], { ORCA_LANG: lang });
  expect({ exit: run.exitCode, flags: ["--purge", "--yes"].filter((f) => !run.stdout.includes(f)), cjk: /[一-鿿]/u.test(run.stdout), stopped: host.commands.some((c) => isStopCmd(c.cmd)), installRoot: existsSync(sb.currentNode) })
    .toEqual({ exit: OK, flags: [], cjk: lang === "zh-CN", stopped: false, installRoot: true });
});

it("AC4: orca uninstall --yes（默认模式）彻底停服并删服务文件、只撤指向本服务端口的 tailscale serve 挂载（绝不 reset）、删启动器与安装根；保留配置、库、备份与日志，防泄露替身与私人词文件原样不动并列出保留清单，替身自带运行时 <shimsDir>/runtime/node 卸载后仍可执行，不碰 herdr-core", async () => {
  const u = await uninstallWorld();
  const { sb, host } = u;
  const [before, owner] = [await stamp(u.guarded), ownerStamp()];
  const run = await runUn(u, ["uninstall", "--yes"]);
  const out = outOf(run);
  expect(run.exitCode, out).toBe(OK);
  expect({ stopped: host.commands.some((c) => isStopCmd(c.cmd)), up: host.up, unit: existsSync(host.serviceFile), envFile: existsSync(u.envFile), launcher: existsSync(join(sb.binDir, "orca")), installRoot: await installLeft(sb) })
    .toEqual({ stopped: true, up: false, unit: false, envFile: false, launcher: false, installRoot: [] });
  expect({ lost: u.data.filter((p) => !existsSync(p)), rows: countRows(sb.dbFile), guarded: await stamp(u.guarded) }).toEqual({ lost: [], rows: ROWS, guarded: before });
  expect(await shimRuntime(sb)).toEqual(RUNTIME_OK(sb));
  expect([join(sb.binDir, "git"), join(sb.binDir, "gh"), sb.shimsDir, "gitleaks-private.toml", "owner-quote-exclude.txt"].filter((p) => !out.includes(p))).toEqual([]);
  const ts = await tailscaleCalls(u);
  expect({ off: offTargets(ts), forbidden: ts.filter((c) => /\breset\b|grafana|10000/u.test(c)) }).toEqual({ off: ["443 /", "8443 /"], forbidden: [] });
  expect({ hc: (await calls(sb)).filter((c) => /^hc /u.test(c) && !/\bversion\b|--version/u.test(c)), owner: ownerStamp() }).toEqual({ hc: [], owner });
});

it("AC4: orca uninstall --purge 非交互缺 --yes 时拒跑：整棵沙盒零改动、不停服，并提示需要 --yes", async () => {
  const u = await uninstallWorld();
  const tree = async (): Promise<readonly (readonly [string, string])[]> => [...(await snapshotTree(u.sb.root))].filter(([rel]) => rel !== "calls.log");
  const before = await tree();
  const run = await runUn(u, ["uninstall", "--purge"]);
  expect({ ok: run.exitCode === OK, yes: outOf(run).includes("--yes"), stopped: u.host.commands.some((c) => isStopCmd(c.cmd)), up: u.host.up }).toEqual({ ok: false, yes: true, stopped: false, up: true });
  expect(await tree()).toEqual(before);
});

it("AC4: orca uninstall --purge --yes 额外删掉配置、凭证、库、备份、日志与状态，但 git / gh 替身、shims（含 gitleaks 与替身自带运行时 runtime/node，卸载后仍可执行）、gitleaks-private.toml、owner-quote-exclude.txt 一律原样保留", async () => {
  const u = await uninstallWorld();
  const before = await stamp(u.guarded);
  const run = await runUn(u, ["uninstall", "--purge", "--yes"]);
  expect(run.exitCode, outOf(run)).toBe(OK);
  const state = join(u.sb.stateDir, "tailscale-host-cache.json");
  expect({ left: [...u.data, state, join(u.sb.binDir, "orca"), u.host.serviceFile].filter((p) => existsSync(p)), installRoot: await installLeft(u.sb), guarded: await stamp(u.guarded), up: u.host.up })
    .toEqual({ left: [], installRoot: [], guarded: before, up: false });
  expect(await shimRuntime(u.sb)).toEqual(RUNTIME_OK(u.sb));
  expect(offTargets(await tailscaleCalls(u))).toEqual(["443 /", "8443 /"]);
});

it("AC4: 真机链路：orca setup 装好的 git / gh 替身在 orca uninstall --yes 删空安装根后仍绑可执行的 <shimsDir>/runtime/node（不会因 current/bin/node 消失而 127）", async () => {
  const { sb, host } = await createWorld({ running: true });
  const setup = await runCli(sb, host, ["setup", "--non-interactive", "--json"]);
  expect(existsSync(join(sb.binDir, "git")), outOf(setup)).toBe(true);
  const run = await runCli(sb, host, ["uninstall", "--yes"]);
  expect(run.exitCode, outOf(run)).toBe(OK);
  expect({ installRoot: await installLeft(sb), ...(await shimRuntime(sb)) }).toEqual({ installRoot: [], ...RUNTIME_OK(sb) });
});

// ---------- AC1：任意命令遇到残局都向 stderr 打恢复指引 ----------
it.each([{ lang: "en", cjk: false }, { lang: "zh-CN", cjk: true }])("AC1: 残留 upgrade-state.json 时任意命令（doctor --json / service status，$lang）都向 stderr 打 --resume / --rollback 恢复指引且不污染 --json 的 stdout；清掉残局后不再提示", async ({ lang, cjk }) => {
  const { sb, host } = await createWorld({ running: true });
  const stateFile = join(sb.stateDir, "upgrade-state.json");
  await writeText(stateFile, `${JSON.stringify({ phase: "switching", fromVersion: "0.8.0", toVersion: VERSION })}\n`);
  const env = { ORCA_LANG: lang };
  const [doctor, status] = [await runCli(sb, host, ["doctor", "--json"], env), await runCli(sb, host, ["service", "status"], env)];
  expect(() => parseDoc(doctor.stdout)).not.toThrow();
  const hinted = (run: CliRun): boolean => run.stderr.includes("orca upgrade --resume") && run.stderr.includes("orca upgrade --rollback") && /[一-鿿]/u.test(run.stderr) === cjk;
  expect({ doctor: hinted(doctor), status: hinted(status) }).toEqual({ doctor: true, status: true });
  await rm(stateFile);
  expect((await runCli(sb, host, ["doctor", "--json"], env)).stderr).not.toContain("--resume");
});

// ---------- AC3：退回 --adopt 接管的安装 ----------
it("AC3: 来自 orca setup --adopt 的安装执行 orca upgrade --rollback --yes 时先停新服务并等进程退出，0600 另存现库为 pre-rollback，恢复迁入前备份库，原样还原原服务文件与 EnvironmentFile 并拉起原服务", async () => {
  const { sb, host } = await createWorld({ running: true, stopPolls: 2 });
  const id = resolveServiceIdentity({ isolated: true, orcaHome: sb.orcaHome });
  const envFile = id.ok ? (resolveServiceFiles({ platform: "linux", homeDir: sb.home, env: sb.env, stateDir: sb.stateDir, identity: id.identity }).envFile ?? "") : "";
  const checkout = join(sb.root, OLD_MARK);
  const envText = `HOME="${sb.home}"\nPATH="/usr/bin:/bin"\nORCA_SERVICE_MODE="1"\nORCA_HOME="${sb.orcaHome}"\nORCA_PORT="${sb.env["ORCA_PORT"] ?? ""}"\nORCA_BOARD_DIST_DIR="${join(checkout, "apps", "board", "dist")}"\n`;
  const unitText = `[Unit]\nDescription=orca-board local backend service\n\n[Service]\nType=simple\nEnvironmentFile=${envFile}\nExecStart="/usr/bin/node" "${join(checkout, "apps", "server", "src", "index.ts")}"\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`;
  await writeText(envFile, envText, 0o600).then(() => writeText(host.serviceFile, unitText)).then(() => writeText(join(checkout, "apps", "server", "src", "index.ts"), "export {};\n"));
  const adopt = await runCli(sb, host, ["setup", "--adopt", "--non-interactive", "--json"]);
  expect({ exit: adopt.exitCode, kind: await host.unitKind(), envRewritten: (await readText(envFile)) !== envText }, outOf(adopt)).toEqual({ exit: OK, kind: "new", envRewritten: true });
  addDeviceRow(sb.dbFile);
  const mark = host.commands.length;
  const run = await runCli(sb, host, ["upgrade", "--rollback", "--yes"]);
  expect(run.exitCode, outOf(run)).toBe(OK);
  const pre = (await readdir(sb.backupsDir)).filter((n) => /^pre-rollback-.+\.sqlite$/u.test(n)).map((n) => join(sb.backupsDir, n));
  expect({ unit: await readText(host.serviceFile), env: await readText(envFile), rows: countRows(sb.dbFile), kind: await host.unitKind(), up: host.up, newAliveAtRestore: host.commands.slice(mark).find((c) => c.unit === "old")?.newPidAlive, pre: pre.length })
    .toEqual({ unit: unitText, env: envText, rows: ROWS, kind: "old", up: true, newAliveAtRestore: false, pre: 1 });
  expect({ mode: (await stat(pre[0] ?? "")).mode & 0o777, rows: countRows(pre[0] ?? "") }).toEqual({ mode: 0o600, rows: { ...ROWS, devices: ROWS.devices + 1 } });
});

// ---------- #1034 验收预写（第 3 条）：回滚路径不篡改旧 plist 备份 ----------
// macOS 上 orca setup --adopt 核对失败自动恢复、以及接管成功后 orca upgrade --rollback --yes 手动退回时，写回并重新加载的都必须是逐字备份下来的
// 旧 plist（哪怕它的 ProcessType 还是 Background），adopt-backup 里的备份文件本身也不被改写。旧 plist 按改动前版本装服务的格式手写，指向旧检出。
async function seedOldDarwinPlist(sb: Sandbox, host: FakeHost): Promise<string> {
  const label = host.serviceFile.slice(host.serviceFile.lastIndexOf("/") + 1).replace(/\.plist$/u, "");
  const env = { HOME: sb.home, ORCA_HOME: sb.orcaHome, ORCA_ISOLATED_RUN: "1", ORCA_PORT: sb.env["ORCA_PORT"] ?? "", ORCA_SERVICE_MODE: "1", PATH: "/usr/bin:/bin" };
  const entry = join(sb.root, OLD_MARK, "apps", "server", "src", "index.ts");
  const text = [
    '<?xml version="1.0" encoding="UTF-8"?>', '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">', '<plist version="1.0">', "<dict>",
    "  <key>Label</key>", `  <string>${label}</string>`, "  <key>ProgramArguments</key>", "  <array>", "    <string>/usr/bin/node</string>", `    <string>${entry}</string>`, "  </array>",
    "  <key>EnvironmentVariables</key>", "  <dict>", ...Object.entries(env).flatMap(([k, v]) => [`    <key>${k}</key>`, `    <string>${v}</string>`]), "  </dict>",
    "  <key>RunAtLoad</key>", "  <true/>", "  <key>KeepAlive</key>", "  <dict>", "    <key>SuccessfulExit</key>", "    <false/>", "  </dict>",
    "  <key>ThrottleInterval</key>", "  <integer>2</integer>", "  <key>ExitTimeOut</key>", "  <integer>15</integer>", "  <key>ProcessType</key>", "  <string>Background</string>",
    "  <key>StandardOutPath</key>", "  <string>/dev/null</string>", "  <key>StandardErrorPath</key>", "  <string>/dev/null</string>", "</dict>", "</plist>", "",
  ].join("\n");
  await writeText(entry, "export {};\n");
  await writeText(host.serviceFile, text, 0o600);
  return text;
}
const ADOPT_1034 = ["setup", "--adopt", "--non-interactive", "--json"] as const;
const plistBackups = (sb: Sandbox): Promise<readonly string[]> => findFiles(sb.root, (p) => p.includes("/adopt-backup/") && p.endsWith(".plist"));
async function restoredState(host: FakeHost, backups: readonly string[]): Promise<Record<string, unknown>> {
  return { plist: await readText(host.serviceFile), backups: await Promise.all(backups.map((p) => readText(p))), lastStarted: host.commands.filter((c) => isStartCmd(c.cmd)).at(-1)?.unit, up: host.up };
}

it("#1034 第 3 条：macOS 上 orca setup --adopt 核对失败自动恢复时，原样写回并重新加载备份的旧 plist（ProcessType=Background 不被改写），备份文件也不被改写", async () => {
  const { sb, host } = await createWorld({ platform: "darwin", running: true, newBuildId: "" });
  const oldPlist = await seedOldDarwinPlist(sb, host);
  const run = await runCli(sb, host, ADOPT_1034);
  expect(run.exitCode, outOf(run)).not.toBe(OK);
  expect(host.commands.some((c) => isStartCmd(c.cmd) && c.unit === "new"), host.commands.map((c) => `${c.unit} ${c.cmd}`).join("\n")).toBe(true);
  const backups = await plistBackups(sb);
  expect(backups.length, run.stdout).toBeGreaterThan(0);
  expect(await restoredState(host, backups)).toEqual({ plist: oldPlist, backups: backups.map(() => oldPlist), lastStarted: "old", up: true });
});

it("#1034 第 3 条：macOS 上接管成功后 orca upgrade --rollback --yes 手动退回时，原样恢复备份的旧 plist（ProcessType=Background 不被改写）并拉起旧服务，备份文件也不被改写", async () => {
  const { sb, host } = await createWorld({ platform: "darwin", running: true });
  const oldPlist = await seedOldDarwinPlist(sb, host);
  const adopt = await runCli(sb, host, ADOPT_1034);
  expect({ exitCode: adopt.exitCode, kind: await host.unitKind() }, outOf(adopt)).toEqual({ exitCode: OK, kind: "new" });
  const backups = await plistBackups(sb);
  expect(backups.length, adopt.stdout).toBeGreaterThan(0);
  const rollback = await runCli(sb, host, ["upgrade", "--rollback", "--yes"]);
  expect(rollback.exitCode, outOf(rollback)).toBe(OK);
  expect(await restoredState(host, backups)).toEqual({ plist: oldPlist, backups: backups.map(() => oldPlist), lastStarted: "old", up: true });
});
