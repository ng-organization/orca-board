import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  runBundledConfigAndOrchPrecheck,
  runBundledSqliteMigrationPrecheck,
} from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_EXIT_CODES, createDefaultCliDeps, runOrcaCli } from "../index.ts";
import { createDefaultServicePlatformAdapter, type ServicePlatformAdapter } from "../system-service/service-platform.ts";
import {
  BUILD_ID, createWorld, disposeWorlds, isMutatingCmd, listChecks, parseDoc, readText, runCli, seedInstalledService, snapshotTree, writeText,
  type CheckView, type CliRun, type FakeHost, type Sandbox,
} from "../testing/setup-doctor.integration-helper.ts";
import { checkSqliteCopyInProcess, exportReadOnlySqliteVacuum } from "./artifact-verify.ts";

function stageRealNodeBinary(stagingDir: string): void {
  const binDir = join(stagingDir, "bin");
  mkdirSync(binDir, { recursive: true });
  try {
    symlinkSync(process.execPath, join(binDir, "node"));
  } catch (err: unknown) {
    if (!(err instanceof Error) || !("code" in err) || err.code !== "EPERM") {
      throw err;
    }
    copyFileSync(process.execPath, join(binDir, "node"));
  }
}

function seedOnlineSqlite(dbFile: string): Buffer {
  mkdirSync(join(dbFile, ".."), { recursive: true });
  const seedDb = new DatabaseSync(dbFile);
  seedDb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);");
  seedDb.exec("INSERT INTO items (label) VALUES ('keep-online-intact');");
  seedDb.exec("PRAGMA user_version = 1;");
  seedDb.close();
  return readFileSync(dbFile);
}

const tempRoots: string[] = [];
const adapter = createDefaultServicePlatformAdapter();

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedMigrationFixture(prefix: string, bodyLines: readonly string[]) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  const dbFile = join(root, "data", "orca.sqlite");
  const beforeBytes = seedOnlineSqlite(dbFile);
  const stagingDir = join(root, "staging");
  stageRealNodeBinary(stagingDir);
  const adapterDir = join(stagingDir, "app", "apps", "server", "src", "adapters");
  mkdirSync(adapterDir, { recursive: true });
  writeFileSync(join(adapterDir, "sqlite-migrations.ts"), bodyLines.join("\n"), "utf8");
  return { dbFile, beforeBytes, stagingDir };
}

describe("upgrade-precheck real bundled Node preflight #2", () => {
  it("blocks broken runSqliteMigrations via <newVersion>/bin/node with 0-byte online DB diff", async () => {
    const { dbFile, beforeBytes, stagingDir } = seedMigrationFixture("orca-precheck-mig-", [
      "export function runSqliteMigrations({ db }: { readonly db: { exec: (sql: string) => void } }): void {",
      "  db.exec('CREATE TABLE partial_change (id INTEGER PRIMARY KEY);');",
      "  throw new Error('simulated_migration_syntax_explosion');",
      "}",
    ]);
    const failed = await runBundledSqliteMigrationPrecheck({
      dbFile, stagingDir, env: process.env,
      runCommand: (b, a, t, o) => adapter.runCommand(b, a, t, o),
      exportVacuumCopy: exportReadOnlySqliteVacuum,
      fallbackCheckCopy: checkSqliteCopyInProcess,
    });
    expect(failed.ok).toBe(false);
    expect(failed.ok ? "" : failed.detail).toContain("simulated_migration_syntax_explosion");
    expect(Buffer.compare(readFileSync(dbFile), beforeBytes)).toBe(0);
    expect(existsSync(`${dbFile}-wal`)).toBe(false);
    expect(existsSync(`${dbFile}-shm`)).toBe(false);
  });

  it("passes valid runSqliteMigrations via <newVersion>/bin/node without mutating online DB", async () => {
    const { dbFile, beforeBytes, stagingDir } = seedMigrationFixture("orca-precheck-ok-", [
      "export function runSqliteMigrations({ db }: { readonly db: { exec: (sql: string) => void } }): void {",
      "  db.exec('ALTER TABLE items ADD COLUMN v2_note TEXT DEFAULT \"ok\";');",
      "  db.exec('PRAGMA user_version = 2;');",
      "}",
    ]);
    const passed = await runBundledSqliteMigrationPrecheck({
      dbFile, stagingDir, env: process.env,
      runCommand: (b, a, t, o) => adapter.runCommand(b, a, t, o),
      exportVacuumCopy: exportReadOnlySqliteVacuum,
      fallbackCheckCopy: checkSqliteCopyInProcess,
    });
    expect(passed).toEqual({ ok: true, usedBundledMigrations: true });
    expect(Buffer.compare(readFileSync(dbFile), beforeBytes)).toBe(0);
    expect(existsSync(`${dbFile}-wal`)).toBe(false);
    expect(existsSync(`${dbFile}-shm`)).toBe(false);
  });
});

describe("upgrade-precheck real bundled Node preflight #3", () => {
  it("executes config.toml & orchestration.toml validation via <newVersion>/bin/node", async () => {
    const root = mkdtempSync(join(tmpdir(), "orca-precheck-cfg-"));
    tempRoots.push(root);
    const staging = join(root, "staging-cfg");
    stageRealNodeBinary(staging);
    mkdirSync(join(staging, "app", "apps", "cli", "src"), { recursive: true });
    symlinkSync(join(process.cwd(), "node_modules"), join(staging, "app", "node_modules"));
    symlinkSync(join(process.cwd(), "packages"), join(staging, "app", "packages"));
    symlinkSync(
      join(process.cwd(), "apps", "cli", "src", "config"),
      join(staging, "app", "apps", "cli", "src", "config"),
    );
    symlinkSync(
      join(process.cwd(), "apps", "cli", "src", "shared"),
      join(staging, "app", "apps", "cli", "src", "shared"),
    );

    const homeDir = join(root, "home");
    const orcaHome = join(root, "isolated-orca");
    const configDir = join(orcaHome, "config");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.toml"), "[server]\nport = 21456\n", "utf8");
    writeFileSync(join(configDir, "orchestration.toml"), "invalid = [unclosed\n", "utf8");

    const badOrch = await runBundledConfigAndOrchPrecheck({
      stagingDir: staging, configDir, homeDir,
      env: { ...process.env, HOME: homeDir }, orcaHomeOverride: orcaHome,
      runCommand: (b, a, t, o) => adapter.runCommand(b, a, t, o),
    });
    expect(badOrch).toMatchObject({ delegated: true, ok: false, kind: "orch" });

    rmSync(join(configDir, "orchestration.toml"), { force: true });
    const goodCfg = await runBundledConfigAndOrchPrecheck({
      stagingDir: staging, configDir, homeDir,
      env: { ...process.env, HOME: homeDir }, orcaHomeOverride: orcaHome,
      runCommand: (b, a, t, o) => adapter.runCommand(b, a, t, o),
    });
    expect(goodCfg).toEqual({ ok: true, delegated: true, port: 21456 });
  });
});

// ---------- #1034 验收预写（第 4 条）：orca doctor 检查 macOS 常驻服务的调度级别（plist 的 ProcessType 与 launchctl print 的 spawn type） ----------
// 在 setup-doctor.integration-helper.ts 的一次性沙盒里先用 orca service install 装好服务（plist 落沙盒真实文件），再按场景改写 plist 的 ProcessType；
// 跑 doctor 时给 launchctl print <domain>/<label> 的作业详情补一行 spawn type。对实现只约定：--json 里每项检查是带字符串 id 与 status 的对象，
// 调度级别检查项的 id / 文案 / 提示会提到 ProcessType、spawn type、Interactive、调度、scheduling 或 priority 之一（不锁具体 id）。
afterEach(disposeWorlds);

const SCHED_1034 = /process[\s_-]?type|spawn[\s_-]?type|(?<!non-)interactive|调度|schedul|priority|优先级/iu;
const QUIET_1034 = /^(?:pass|not_applicable)$/u;
const checks1034 = (run: CliRun): readonly CheckView[] => listChecks(parseDoc(run.stdout));
const sched1034 = (checks: readonly CheckView[]): readonly CheckView[] => checks.filter((c) => SCHED_1034.test(c.text));
const leaks1034 = (sb: Sandbox, text: string): boolean => [sb.root, sb.root.replace(/^\/private\//u, "/"), sb.home].some((p) => text.includes(p));

/** 把已装 plist 的 ProcessType 改成指定值（null 表示删掉这个键），其余内容不动。 */
async function setProcessType1034(host: FakeHost, value: string | null): Promise<void> {
  const text = (await readText(host.serviceFile)).replace(/[ \t]*<key>ProcessType<\/key>\s*<string>[^<]*<\/string>\n?/u, "");
  const line = value === null ? "" : `  <key>ProcessType</key>\n  <string>${value}</string>\n`;
  await writeText(host.serviceFile, text.replace(/<\/dict>\s*<\/plist>\s*$/u, `${line}</dict>\n</plist>\n`), 0o600);
}

async function darwinDoctorWorld(processType: string | null): Promise<{ readonly sb: Sandbox; readonly host: FakeHost }> {
  const { sb, host } = await createWorld({ platform: "darwin", running: true, runningBuildId: BUILD_ID });
  const install = await runCli(sb, host, ["service", "install"]);
  expect(install.exitCode, `${install.stdout}\n${install.stderr}`).toBe(CLI_EXIT_CODES.OK);
  await setProcessType1034(host, processType);
  return { sb, host };
}

/** 跑 doctor；spawnType 不为 null 时给作业详情补一行 `spawn type = …`（服务未加载时 launchctl print 照常答找不到）。 */
async function doctor1034(sb: Sandbox, host: FakeHost, argv: readonly string[], spawnType: string | null, lang = "en"): Promise<CliRun> {
  const out = { stdout: "", stderr: "" };
  const wrapped: ServicePlatformAdapter = {
    ...host.adapter,
    runCommand: async (bin, args, timeoutMs, options) => {
      const res = await host.adapter.runCommand(bin, args, timeoutMs, options);
      const jobPrint = bin.endsWith("launchctl") && args[0] === "print" && (args[1] ?? "").split("/").length >= 3 && res.exitCode === 0;
      return jobPrint && spawnType !== null ? { ...res, stdout: res.stdout.replace(/\n?$/u, `\n\tspawn type = ${spawnType}\n`) } : res;
    },
  };
  const deps = createDefaultCliDeps({
    env: { ...sb.env, ORCA_LANG: lang }, homeDir: sb.home, realHomeDir: sb.home, cwd: sb.root,
    writeStdout: (t) => { out.stdout += t; }, writeStderr: (t) => { out.stderr += t; },
    serviceAdapter: wrapped, runTailscaleCommand: host.tailscaleRunner, fetchImpl: (request) => globalThis.fetch(request),
  });
  return { exitCode: await runOrcaCli(argv, deps), ...out };
}

it.each([
  { label: "Background", processType: "Background", spawnType: "background (5)" },
  { label: "缺失 ProcessType", processType: null, spawnType: "daemon (3)" },
  { label: "非 Interactive（Standard）", processType: "Standard", spawnType: "daemon (3)" },
])("#1034 第 4 条：已装 plist 为 $label 时 orca doctor --json 把调度级别检查标为 warn 并给出修复提示；只读、不改任何文件、不输出本机绝对路径", async ({ processType, spawnType }) => {
  const { sb, host } = await darwinDoctorWorld(processType);
  const tree = async (): Promise<readonly (readonly [string, string])[]> => [...(await snapshotTree(sb.root))].filter(([rel]) => rel !== "calls.log");
  const [before, writeMark, cmdMark] = [await tree(), host.writes.length, host.commands.length];
  const run = await doctor1034(sb, host, ["doctor", "--json"], spawnType);
  const warned = sched1034(checks1034(run)).filter((c) => c.status === "warn");
  expect(warned.length, run.stdout).toBeGreaterThan(0);
  const noHint = warned.filter((c) => !/restart|重启|reinstall|重新安装|service install|upgrade|升级/iu.test(c.text));
  expect({ noHint: noHint.map((c) => c.text), leaks: sched1034(checks1034(run)).filter((c) => leaks1034(sb, c.text)).map((c) => c.text) }).toEqual({ noHint: [], leaks: [] });
  expect({ tree: await tree(), writes: host.writes.slice(writeMark), mutating: host.commands.slice(cmdMark).map((c) => c.cmd).filter(isMutatingCmd) }).toEqual({ tree: before, writes: [], mutating: [] });
});

it("#1034 第 4 条：已装 plist 已是 Interactive 但运行中 launchctl print 仍显示 spawn type = background (5)（改了文件未重启）时 orca doctor --json 标 warn 并提示重启，不改 plist", async () => {
  const { sb, host } = await darwinDoctorWorld("Interactive");
  const plist = await readText(host.serviceFile);
  const run = await doctor1034(sb, host, ["doctor", "--json"], "background (5)");
  const warned = sched1034(checks1034(run)).filter((c) => c.status === "warn");
  expect(warned.length, run.stdout).toBeGreaterThan(0);
  expect({ bad: warned.filter((c) => !/restart|重启/iu.test(c.text) || leaks1034(sb, c.text)).map((c) => c.text), plist: await readText(host.serviceFile) }).toEqual({ bad: [], plist });
});

it("#1034 第 4 条：已装 plist 为 Interactive 且运行中 spawn type = interactive (4)、或服务未运行时，orca doctor --json 的同一调度级别检查项为 pass，没有调度级别告警", async () => {
  const { sb, host } = await darwinDoctorWorld("Background");
  const ids = [...new Set(sched1034(checks1034(await doctor1034(sb, host, ["doctor", "--json"], "background (5)"))).filter((c) => c.status === "warn").map((c) => c.id))];
  expect(ids.length).toBeGreaterThan(0);
  await setProcessType1034(host, "Interactive");
  for (const running of [true, false]) {
    host.up = running;
    const all = checks1034(await doctor1034(sb, host, ["doctor", "--json"], running ? "interactive (4)" : null));
    expect({ status: Object.fromEntries(ids.map((id) => [id, all.find((c) => c.id === id)?.status ?? "missing"])), alarms: sched1034(all).filter((c) => !QUIET_1034.test(c.status)).map((c) => c.text) }, `running=${String(running)}`)
      .toEqual({ status: Object.fromEntries(ids.map((id) => [id, "pass"])), alarms: [] });
  }
});

it.each([
  { lang: "en", cjk: false },
  { lang: "zh-CN", cjk: true },
])("#1034 第 4 条：已装 plist 仍为 Background 时 orca doctor 文本输出（$lang）给出明确的调度级别提示，不带本机绝对路径", async ({ lang, cjk }) => {
  const { sb, host } = await darwinDoctorWorld("Background");
  const run = await doctor1034(sb, host, ["doctor"], "background (5)", lang);
  const lines = run.stdout.split("\n").filter((l) => SCHED_1034.test(l) && /\bWARN\b|警告|告警/iu.test(l));
  expect(lines.length, run.stdout).toBeGreaterThan(0);
  expect(lines.filter((l) => /[一-鿿]/u.test(l) !== cjk || leaks1034(sb, l))).toEqual([]);
});

it("#1034 第 4 条：Linux 上已装常驻服务时 orca doctor --json 不误报 macOS ProcessType 调度级别告警", async () => {
  const { sb, host } = await createWorld({ platform: "linux", running: true, runningBuildId: BUILD_ID });
  await seedInstalledService(sb);
  const cmdMark = host.commands.length;
  const run = await doctor1034(sb, host, ["doctor", "--json"], null);
  expect({ alarms: sched1034(checks1034(run)).filter((c) => !QUIET_1034.test(c.status)).map((c) => c.text), launchctl: host.commands.slice(cmdMark).filter((c) => c.cmd.startsWith("launchctl ")).length }, run.stdout)
    .toEqual({ alarms: [], launchctl: 0 });
});
