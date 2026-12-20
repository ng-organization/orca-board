import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { deriveBoardBuildId } from "@orca-board/contract";
import { encodeTarArchiveBuffer, resolveInstallPaths, resolveRuntimePaths, writeInstallReceiptAtomic } from "@orca-board/host-runtime";
import { createDefaultCliDeps } from "../runner.ts";
import { resolveCliConfig } from "../config/config.ts";
import { resolveServiceFiles, resolveServiceIdentity } from "../system-service/service-spec.ts";
import { executeDoctorCommand } from "./doctor-command.ts";
import { executeSetupAdopt } from "./setup-adopt.ts";
import { buildAndActivateFromCheckout, deriveVersionDirBuildId, extractArchiveIntoVersionDir } from "./setup-adopt-checkout.ts";

const tempDirs: string[] = [];

function makeSandbox() {
  const root = mkdtempSync(join(tmpdir(), "orca-r2-test-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const orcaHome = join(root, "orca-home");
  const env: Record<string, string> = { HOME: home, ORCA_HOME: orcaHome, ORCA_ISOLATED_RUN: "1", ORCA_LANG: "en", PATH: "/usr/bin:/bin" };
  const installPaths = resolveInstallPaths({ env, homeDir: home });
  const runtimePaths = resolveRuntimePaths({ env, homeDir: home });
  env["ORCA_INSTALL_ROOT"] = installPaths.installRoot;
  mkdirSync(home, { recursive: true });
  mkdirSync(runtimePaths.dataDir, { recursive: true });
  mkdirSync(runtimePaths.stateDir, { recursive: true });
  mkdirSync(runtimePaths.configDir, { recursive: true });
  return { root, home, orcaHome, env, installPaths, runtimePaths };
}

function seedManagedCurrent(installRoot: string, version = "0.9.0", buildId?: string): string {
  const verDir = join(installRoot, "versions", version);
  mkdirSync(join(verDir, "bin"), { recursive: true });
  mkdirSync(join(verDir, "app", "apps", "server", "src"), { recursive: true });
  writeFileSync(join(verDir, "bin", "node"), "#!/bin/sh\necho v26\n", "utf8");
  chmodSync(join(verDir, "bin", "node"), 0o755);
  writeFileSync(join(verDir, "app", "apps", "server", "src", "index.ts"), "export {};\n", "utf8");
  if (buildId !== undefined) writeFileSync(join(verDir, "release-metadata.json"), JSON.stringify({ buildId }), "utf8");
  symlinkSync(join("versions", version), join(installRoot, "current"));
  return verDir;
}

function seedWalDb(dbFile: string, userVersion = 17): void {
  const db = new DatabaseSync(dbFile);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE devices (device_id TEXT PRIMARY KEY) STRICT; CREATE TABLE agent_records (agent_id TEXT PRIMARY KEY) STRICT;");
  db.prepare("INSERT INTO devices VALUES (?)").run("d1");
  db.prepare("INSERT INTO agent_records VALUES (?)").run("a1");
  db.exec(`PRAGMA user_version = ${String(userVersion)}`);
  db.close();
  for (const name of readdirSync(join(dbFile, ".."))) {
    if (name.endsWith("-wal") || name.endsWith("-shm")) rmSync(join(dbFile, "..", name), { force: true });
  }
}

function unitPathForLinux(sb: ReturnType<typeof makeSandbox>, stateDir: string): string {
  const idRes = resolveServiceIdentity({ isolated: true, orcaHome: sb.orcaHome });
  if (!idRes.ok) throw new Error("id");
  return resolveServiceFiles({ platform: "linux", homeDir: sb.home, env: sb.env, stateDir, identity: idRes.identity }).serviceFile;
}

function okCmd(stdout = "") {
  return { exitCode: 0, stdout, stderr: "", timedOut: false, spawnErrorCode: null };
}

function healthRes(pid: number, buildId: string): Response {
  return new Response(JSON.stringify({ ok: true, pid, buildId, releaseVersion: "0.9.0", releaseSeq: 9, contractVersion: "1.0.0", startedAt: "2026-12-01T00:00:00.000Z" }), { status: 200, headers: { "content-type": "application/json" } });
}

function checkoutStub(versionDir: string, buildId: string): void {
  mkdirSync(join(versionDir, "bin"), { recursive: true });
  mkdirSync(join(versionDir, "app", "apps", "server", "src"), { recursive: true });
  writeFileSync(join(versionDir, "bin", "node"), "#!/bin/sh\necho v26\n", "utf8");
  chmodSync(join(versionDir, "bin", "node"), 0o755);
  writeFileSync(join(versionDir, "app", "apps", "server", "src", "index.ts"), "export {};\n", "utf8");
  writeFileSync(join(versionDir, "release-metadata.json"), JSON.stringify({ buildId }), "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("doctor reads a closed WAL-mode SQLite database without creating -wal or -shm files", async () => {
  const sb = makeSandbox();
  seedWalDb(sb.runtimePaths.dbFile, 17);
  const deps = createDefaultCliDeps({ env: sb.env, homeDir: sb.home, realHomeDir: sb.home, runTailscaleCommand: () => Promise.resolve({ ok: false, kind: "not_installed", detail: "none" }) });
  const cfg = await resolveCliConfig(deps);
  if (!cfg.ok) throw new Error("expected config ok");
  const report = await executeDoctorCommand({ env: sb.env, homeDir: sb.home, realHomeDir: sb.home, config: cfg.config, configFailure: null, adapter: { ...deps.serviceAdapter, fetchImpl: () => Promise.reject(new TypeError("stubbed offline")) }, runTailscaleCommand: deps.runTailscaleCommand, translator: deps.translator });
  expect(report.checks.find((c) => c.id === "sqlite_database")?.status).toBe("pass");
  expect(readdirSync(sb.runtimePaths.dataDir)).toEqual(["orca-board.sqlite"]);
});

it("adopt pre-flight aborts when current/bin/node is missing without stopping the running service", async () => {
  const sb = makeSandbox();
  seedWalDb(sb.runtimePaths.dbFile, 17);
  const commands: string[] = [];
  const envFile = join(sb.runtimePaths.stateDir, "old.env");
  const unitPath = unitPathForLinux(sb, sb.runtimePaths.stateDir);
  mkdirSync(join(unitPath, ".."), { recursive: true });
  writeFileSync(envFile, `ORCA_DATA_DIR="${sb.runtimePaths.dataDir}"\nORCA_STATE_DIR="${sb.runtimePaths.stateDir}"\n`, "utf8");
  writeFileSync(unitPath, `[Service]\nEnvironmentFile=${envFile}\nExecStart=/usr/bin/node /old/index.ts\n`, "utf8");
  const deps = createDefaultCliDeps({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home,
    serviceAdapter: {
      platform: "linux", execPath: "/usr/bin/node", getUid: () => 501,
      runCommand: (bin, args) => { commands.push(`${bin} ${args.join(" ")}`); return Promise.resolve(okCmd()); },
      writeFileAtomic: (p, c) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, c, "utf8"); return Promise.resolve(); },
      readFileIfExists: (p) => Promise.resolve(existsSync(p) ? readFileSync(p, "utf8") : null),
      removeFileIfExists: () => Promise.resolve(false), fileExists: (p) => Promise.resolve(existsSync(p)),
      fetchImpl: (req) => globalThis.fetch(req), sleep: () => Promise.resolve(), nowMs: () => 0,
    },
  });
  const cfg = await resolveCliConfig(deps);
  if (!cfg.ok) throw new Error("expected config ok");
  const report = await executeSetupAdopt({ env: sb.env, homeDir: sb.home, config: cfg.config, adapter: deps.serviceAdapter, translator: deps.translator });
  expect(report.ok).toBe(false);
  expect(commands.filter((c) => c.includes("stop"))).toEqual([]);
});

it("adopt --from-checkout aborts when stop fails without writing receipt after activating current link", async () => {
  const sb = makeSandbox();
  seedWalDb(sb.runtimePaths.dbFile, 17);
  const files = new Map<string, string>();
  const envFile = join(sb.runtimePaths.stateDir, "old.env");
  files.set(envFile, `HOME="${sb.home}"\nORCA_DATA_DIR="${sb.runtimePaths.dataDir}"\nORCA_STATE_DIR="${sb.runtimePaths.stateDir}"\nORCA_PORT="49111"\n`);
  const unitPath = unitPathForLinux(sb, sb.runtimePaths.stateDir);
  files.set(unitPath, `[Service]\nEnvironmentFile=${envFile}\nExecStart=/usr/bin/node /old/index.ts\n`);
  const deps = createDefaultCliDeps({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home,
    serviceAdapter: {
      platform: "linux", execPath: "/usr/bin/node", getUid: () => 501,
      runCommand: (bin, args) => {
        const cmd = `${bin} ${args.join(" ")}`;
        if (cmd.includes("is-inside-work-tree")) return Promise.resolve(okCmd("true\n"));
        if (cmd.includes("rev-parse --short=12")) return Promise.resolve(okCmd("deadbeef1234\n"));
        if (cmd.includes("rev-parse HEAD")) return Promise.resolve(okCmd(`deadbeef1234${"a".repeat(28)}\n`));
        if (cmd.includes("systemctl --user show")) return Promise.resolve(okCmd("LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=777\nUnitFileState=enabled\nExecMainStatus=0\n"));
        if (cmd.includes("systemctl --user stop")) return Promise.resolve({ exitCode: 1, stdout: "", stderr: "stop denied", timedOut: false, spawnErrorCode: null });
        return Promise.resolve(okCmd());
      },
      writeFileAtomic: (p, c) => { files.set(p, c); return Promise.resolve(); },
      readFileIfExists: (p) => Promise.resolve(files.get(p) ?? null),
      removeFileIfExists: () => Promise.resolve(false), fileExists: (p) => Promise.resolve(files.has(p) || existsSync(p)),
      fetchImpl: (req) => globalThis.fetch(req), sleep: () => Promise.resolve(), nowMs: () => 0,
    },
  });
  const cfg = await resolveCliConfig(deps);
  if (!cfg.ok) throw new Error("expected config ok");
  const report = await executeSetupAdopt({
    env: sb.env, homeDir: sb.home, config: cfg.config, adapter: deps.serviceAdapter, translator: deps.translator,
    fromCheckout: join(sb.root, "repo"),
    checkoutBuilder: ({ versionDir }) => { checkoutStub(versionDir, "build-checkout-1"); return Promise.resolve({ ok: true, buildId: "build-checkout-1" }); },
  });
  expect(report.ok).toBe(false);
  expect(report.checks[0]?.id).toBe("adopt_stop");
  expect(readlinkSync(join(sb.installPaths.installRoot, "current"))).toBe(join("versions", "checkout-deadbeef1234"));
  expect(lstatSync(sb.installPaths.launcherFile).isSymbolicLink()).toBe(false);
  expect(existsSync(join(sb.installPaths.installRoot, "install-receipt.json"))).toBe(false);
});

it("adopt backs up service.env on success and drops stale previousBackupPath when no db exists", async () => {
  const sb = makeSandbox();
  seedManagedCurrent(sb.installPaths.installRoot, "0.9.0", "build-9");
  await writeInstallReceiptAtomic(sb.installPaths.installRoot, { installMethod: "official-script", version: "0.9.0", releaseSeq: 9, buildId: "build-9", installedAt: "2026-12-01T00:00:00.000Z", previousBackupPath: "/stale/backup.sqlite" });
  const files = new Map<string, string>();
  const envFile = join(sb.runtimePaths.stateDir, "old.env");
  const envText = `HOME="${sb.home}"\nORCA_DATA_DIR="${sb.runtimePaths.dataDir}"\nORCA_STATE_DIR="${sb.runtimePaths.stateDir}"\nORCA_PORT="49112"\n`;
  files.set(envFile, envText);
  const unitPath = unitPathForLinux(sb, sb.runtimePaths.stateDir);
  files.set(unitPath, `[Service]\nEnvironmentFile=${envFile}\nExecStart=/usr/bin/node /old/index.ts\n`);
  let running = true;
  const cmds: string[] = [];
  const deps = createDefaultCliDeps({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home,
    serviceAdapter: {
      platform: "linux", execPath: "/usr/bin/node", getUid: () => 501,
      runCommand: (bin, args) => {
        const cmd = `${bin} ${args.join(" ")}`;
        cmds.push(cmd);
        if (cmd.includes("systemctl --user stop")) running = false;
        if (cmd.includes("systemctl --user start")) running = true;
        if (cmd.includes("systemctl --user show")) {
          return Promise.resolve(okCmd(running ? "LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=888\nUnitFileState=enabled\nExecMainStatus=0\n" : "LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\nUnitFileState=enabled\nExecMainStatus=0\n"));
        }
        return Promise.resolve(okCmd());
      },
      writeFileAtomic: (p, c) => { files.set(p, c); return Promise.resolve(); },
      readFileIfExists: (p) => Promise.resolve(files.get(p) ?? null),
      removeFileIfExists: () => Promise.resolve(false), fileExists: (p) => Promise.resolve(files.has(p) || existsSync(p)),
      fetchImpl: () => Promise.resolve(healthRes(888, "build-9")), sleep: () => Promise.resolve(), nowMs: () => 0,
    },
  });
  const cfg = await resolveCliConfig(deps);
  if (!cfg.ok) throw new Error("expected config ok");
  const report = await executeSetupAdopt({ env: sb.env, homeDir: sb.home, config: cfg.config, adapter: deps.serviceAdapter, translator: deps.translator, timeoutMs: 1000 });
  expect(report.ok).toBe(true);
  expect(cmds.some((c) => c.includes("systemctl --user enable"))).toBe(true);
  expect(report.receipt?.previousBackupPath).toBeUndefined();
  const backupDir = report.receipt?.previousServiceBackup ?? "";
  expect(files.get(join(backupDir, "service.env"))).toBe(envText);
});

it("adopt restarts old service and waits for readiness if backup throws after stop", async () => {
  const sb = makeSandbox();
  seedManagedCurrent(sb.installPaths.installRoot, "0.9.0", "build-9");
  const files = new Map<string, string>();
  const envFile = join(sb.runtimePaths.stateDir, "old.env");
  files.set(envFile, `HOME="${sb.home}"\nORCA_DATA_DIR="${sb.runtimePaths.dataDir}"\nORCA_STATE_DIR="${sb.runtimePaths.stateDir}"\nORCA_PORT="49113"\n`);
  const unitPath = unitPathForLinux(sb, sb.runtimePaths.stateDir);
  files.set(unitPath, `[Service]\nEnvironmentFile=${envFile}\nExecStart=/usr/bin/node /old/index.ts\n`);
  let running = true;
  let restarted = false;
  const deps = createDefaultCliDeps({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home,
    serviceAdapter: {
      platform: "linux", execPath: "/usr/bin/node", getUid: () => 501,
      runCommand: (bin, args) => {
        const cmd = `${bin} ${args.join(" ")}`;
        if (cmd.includes("systemctl --user stop")) running = false;
        if (cmd.includes("systemctl --user restart")) { running = true; restarted = true; }
        if (cmd.includes("systemctl --user show")) {
          return Promise.resolve(okCmd(running ? "LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=999\nUnitFileState=enabled\nExecMainStatus=0\n" : "LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\nUnitFileState=enabled\nExecMainStatus=0\n"));
        }
        return Promise.resolve(okCmd());
      },
      writeFileAtomic: (p) => { if (p.includes("adopt-backup")) return Promise.reject(new Error("ENOSPC disk full")); return Promise.resolve(); },
      readFileIfExists: (p) => Promise.resolve(files.get(p) ?? null),
      removeFileIfExists: () => Promise.resolve(false), fileExists: (p) => Promise.resolve(files.has(p) || existsSync(p)),
      fetchImpl: () => Promise.resolve(healthRes(999, "old-build")), sleep: () => Promise.resolve(), nowMs: () => 0,
    },
  });
  const cfg = await resolveCliConfig(deps);
  if (!cfg.ok) throw new Error("expected config ok");
  const report = await executeSetupAdopt({ env: sb.env, homeDir: sb.home, config: cfg.config, adapter: deps.serviceAdapter, translator: deps.translator, timeoutMs: 1000 });
  expect(report.ok).toBe(false);
  expect(restarted).toBe(true);
  expect(report.checks[0]?.summary).toContain("ENOSPC disk full");
});

it("buildAndActivateFromCheckout refuses incomplete version dir without touching current or launcher", async () => {
  const sb = makeSandbox();
  seedManagedCurrent(sb.installPaths.installRoot, "0.9.0", "build-9");
  mkdirSync(sb.installPaths.binDir, { recursive: true });
  writeFileSync(sb.installPaths.launcherFile, "#!/bin/sh\n# old launcher\n", "utf8");
  const deps = createDefaultCliDeps({ env: sb.env, homeDir: sb.home, realHomeDir: sb.home });
  const res = await buildAndActivateFromCheckout({
    checkoutPath: sb.root, shortSha: "abc123456789", installRoot: sb.installPaths.installRoot, binDir: sb.installPaths.binDir,
    adapter: deps.serviceAdapter,
    checkoutBuilder: ({ versionDir }) => {
      mkdirSync(join(versionDir, "bin"), { recursive: true });
      writeFileSync(join(versionDir, "bin", "node"), "#!/bin/sh\n", "utf8");
      return Promise.resolve({ ok: true, buildId: "bad" });
    },
  });
  expect(res.ok).toBe(false);
  expect(readlinkSync(join(sb.installPaths.installRoot, "current"))).toBe(join("versions", "0.9.0"));
  expect(readFileSync(sb.installPaths.launcherFile, "utf8")).toContain("# old launcher");
});

it("extractArchiveIntoVersionDir unpacks archive and derives buildId matching deriveBoardBuildId", async () => {
  const sb = makeSandbox();
  const indexHtml = '<html><script src="/assets/index.js"></script></html>';
  const entryJs = "console.log('orca');\n";
  const tarBuf = encodeTarArchiveBuffer([
    { path: "bin/node", kind: "file", mode: 0o755, content: Buffer.from("#!/bin/sh\necho v26\n") },
    { path: "app/apps/server/src/index.ts", kind: "file", content: Buffer.from("export {};\n") },
    { path: "app/apps/board/dist/index.html", kind: "file", content: Buffer.from(indexHtml) },
    { path: "app/apps/board/dist/assets/index.js", kind: "file", content: Buffer.from(entryJs) },
  ]);
  const archivePath = join(sb.root, "bundle.tar.gz");
  writeFileSync(archivePath, gzipSync(tarBuf));
  const versionDir = join(sb.installPaths.installRoot, "versions", "checkout-abc123");
  expect(await extractArchiveIntoVersionDir(archivePath, versionDir)).toEqual({ ok: true });
  expect(deriveVersionDirBuildId(versionDir)).toBe(deriveBoardBuildId(indexHtml, [entryJs]));
});

it("adopt falls back to user/<uid> on headless darwin and restarts Background old plist waiting for readiness", async () => {
  const sb = makeSandbox();
  seedManagedCurrent(sb.installPaths.installRoot, "0.9.0", "build-9");
  const idRes = resolveServiceIdentity({ isolated: true, orcaHome: sb.orcaHome });
  if (!idRes.ok) throw new Error("id");
  const plistPath = resolveServiceFiles({ platform: "darwin", homeDir: sb.home, env: sb.env, stateDir: sb.runtimePaths.stateDir, identity: idRes.identity }).serviceFile;
  const oldPlist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${idRes.identity.darwinLabel}</string><key>LimitLoadToSessionType</key><string>Background</string><key>EnvironmentVariables</key><dict><key>ORCA_DATA_DIR</key><string>${sb.runtimePaths.dataDir}</string><key>ORCA_STATE_DIR</key><string>${sb.runtimePaths.stateDir}</string><key>ORCA_PORT</key><string>49114</string></dict></dict></plist>\n`;
  const files = new Map<string, string>([[plistPath, oldPlist]]);
  let loaded = true;
  const cmds: string[] = [];
  const deps = createDefaultCliDeps({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home,
    serviceAdapter: {
      platform: "darwin", execPath: "/usr/bin/node", getUid: () => 501,
      runCommand: (bin, args) => {
        const cmd = `${bin} ${args.join(" ")}`;
        cmds.push(cmd);
        if (cmd === "launchctl print gui/501") return Promise.resolve({ exitCode: 113, stdout: "", stderr: "Could not find domain", timedOut: false, spawnErrorCode: null });
        if (cmd === "launchctl print user/501") return Promise.resolve(okCmd("domain = user/501\n"));
        if (cmd.startsWith("launchctl bootout user/501/")) { loaded = false; return Promise.resolve(okCmd()); }
        if (cmd.startsWith("launchctl bootstrap user/501 ")) { loaded = true; return Promise.resolve(okCmd()); }
        if (cmd.startsWith("launchctl print user/501/")) return Promise.resolve(loaded ? okCmd("state = running\npid = 4242\n") : { exitCode: 113, stdout: "", stderr: "Could not find service", timedOut: false, spawnErrorCode: null });
        return Promise.resolve(okCmd());
      },
      writeFileAtomic: (p, c) => { files.set(p, c); return Promise.resolve(); },
      readFileIfExists: (p) => Promise.resolve(files.get(p) ?? null),
      removeFileIfExists: () => Promise.resolve(false), fileExists: (p) => Promise.resolve(files.has(p) || existsSync(p)),
      fetchImpl: () => Promise.resolve(healthRes(4242, "wrong-build")), sleep: () => Promise.resolve(), nowMs: () => 0,
    },
  });
  const cfg = await resolveCliConfig(deps);
  if (!cfg.ok) throw new Error("expected config ok");
  const report = await executeSetupAdopt({ env: sb.env, homeDir: sb.home, config: cfg.config, adapter: deps.serviceAdapter, translator: deps.translator, timeoutMs: 1000 });
  expect(report.ok).toBe(false);
  expect(cmds.filter((c) => c.startsWith("launchctl bootstrap user/501 ")).length).toBe(2);
  expect(files.get(plistPath)).toBe(oldPlist);
  expect(report.checks[0]?.summary).toContain("reverted");
});
