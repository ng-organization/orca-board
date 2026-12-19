import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { resolveInstallPaths, resolveRuntimePaths } from "@orca-board/host-runtime";
import { createDefaultCliDeps } from "../runner.ts";
import { resolveCliConfig } from "../config/config.ts";
import { executeDoctorCommand } from "./doctor-command.ts";
import { executeSetupAdopt } from "./setup-adopt.ts";

const tempDirs: string[] = [];

function makeSandbox() {
  const root = mkdtempSync(join(tmpdir(), "orca-r1-test-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const orcaHome = join(root, "orca-home");
  const env: Record<string, string> = {
    HOME: home, ORCA_HOME: orcaHome, ORCA_ISOLATED_RUN: "1", ORCA_LANG: "en", PATH: "/usr/bin:/bin",
  };
  const installPaths = resolveInstallPaths({ env, homeDir: home });
  const runtimePaths = resolveRuntimePaths({ env, homeDir: home });
  env["ORCA_INSTALL_ROOT"] = installPaths.installRoot;
  mkdirSync(home, { recursive: true });
  mkdirSync(runtimePaths.dataDir, { recursive: true });
  mkdirSync(runtimePaths.stateDir, { recursive: true });
  mkdirSync(runtimePaths.configDir, { recursive: true });
  return { root, home, orcaHome, env, installPaths, runtimePaths };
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

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("doctor reads a closed WAL-mode SQLite database without creating -wal or -shm files", async () => {
  const sb = makeSandbox();
  seedWalDb(sb.runtimePaths.dbFile, 17);
  expect(readdirSync(sb.runtimePaths.dataDir)).toEqual(["orca-board.sqlite"]);

  const deps = createDefaultCliDeps({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home,
    runTailscaleCommand: () => Promise.resolve({ ok: false, kind: "not_installed", detail: "none" }),
  });
  const cfg = await resolveCliConfig(deps);
  if (!cfg.ok) throw new Error("expected config ok");
  const report = await executeDoctorCommand({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home,
    config: cfg.config, configFailure: null,
    adapter: deps.serviceAdapter, runTailscaleCommand: deps.runTailscaleCommand, translator: deps.translator,
  });
  expect(report.checks.find((c) => c.id === "sqlite_database")?.status).toBe("pass");
  expect(readdirSync(sb.runtimePaths.dataDir)).toEqual(["orca-board.sqlite"]);
  expect(existsSync(`${sb.runtimePaths.dbFile}-wal`)).toBe(false);
  expect(existsSync(`${sb.runtimePaths.dbFile}-shm`)).toBe(false);
});

it("adopt pre-flight aborts when current/bin/node is missing without stopping the running service", async () => {
  const sb = makeSandbox();
  seedWalDb(sb.runtimePaths.dbFile, 17);
  const commands: string[] = [];
  const serviceFile = join(sb.home, ".config", "systemd", "user", "old.service");
  const envFile = join(sb.runtimePaths.stateDir, "old.env");
  mkdirSync(join(sb.home, ".config", "systemd", "user"), { recursive: true });
  writeFileSync(envFile, `ORCA_DATA_DIR="${sb.runtimePaths.dataDir}"\nORCA_STATE_DIR="${sb.runtimePaths.stateDir}"\n`, "utf8");
  writeFileSync(serviceFile, `[Service]\nEnvironmentFile=${envFile}\nExecStart=/usr/bin/node /old/index.ts\n`, "utf8");

  const deps = createDefaultCliDeps({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home,
    serviceAdapter: {
      platform: "linux", execPath: "/usr/bin/node", getUid: () => 501,
      runCommand: (bin, args) => { commands.push(`${bin} ${args.join(" ")}`); return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null }); },
      writeFileAtomic: (p, c) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, c, "utf8"); return Promise.resolve(); },
      readFileIfExists: (p) => Promise.resolve(existsSync(p) ? readFileSync(p, "utf8") : null),
      removeFileIfExists: () => Promise.resolve(false),
      fileExists: (p) => Promise.resolve(existsSync(p)),
      fetchImpl: (req) => globalThis.fetch(req),
      sleep: () => Promise.resolve(), nowMs: () => 0,
    },
  });
  const cfg = await resolveCliConfig(deps);
  if (!cfg.ok) throw new Error("expected config ok");
  const report = await executeSetupAdopt({
    env: sb.env, homeDir: sb.home, config: cfg.config,
    adapter: deps.serviceAdapter, translator: deps.translator,
  });
  expect(report.ok).toBe(false);
  expect(commands.filter((c) => c.includes("stop"))).toEqual([]);
});

it("adopt --from-checkout activates versions/checkout-<sha>, atomic current link, POSIX wrapper launcher, and backs up service.env", async () => {
  const sb = makeSandbox();
  seedWalDb(sb.runtimePaths.dbFile, 17);
  const serviceFiles = new Map<string, string>();
  const envFile = join(sb.runtimePaths.stateDir, "old.env");
  const envText = `HOME="${sb.home}"\nORCA_DATA_DIR="${sb.runtimePaths.dataDir}"\nORCA_STATE_DIR="${sb.runtimePaths.stateDir}"\nORCA_PORT="49111"\n`;
  serviceFiles.set(envFile, envText);
  const deps = createDefaultCliDeps({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home,
    serviceAdapter: {
      platform: "linux", execPath: "/usr/bin/node", getUid: () => 501,
      runCommand: (bin, args) => {
        const cmd = `${bin} ${args.join(" ")}`;
        if (cmd.includes("is-inside-work-tree")) return Promise.resolve({ exitCode: 0, stdout: "true\n", stderr: "", timedOut: false, spawnErrorCode: null });
        if (cmd.includes("status --porcelain")) return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null });
        if (cmd.includes("merge-base")) return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null });
        if (cmd.includes("rev-parse --short=12")) return Promise.resolve({ exitCode: 0, stdout: "deadbeef1234\n", stderr: "", timedOut: false, spawnErrorCode: null });
        if (cmd.includes("systemctl --user show")) return Promise.resolve({ exitCode: 0, stdout: "LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=777\nUnitFileState=enabled\nExecMainStatus=0\n", stderr: "", timedOut: false, spawnErrorCode: null });
        if (cmd.includes("systemctl --user stop")) return Promise.resolve({ exitCode: 1, stdout: "", stderr: "stop denied", timedOut: false, spawnErrorCode: null });
        return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", timedOut: false, spawnErrorCode: null });
      },
      writeFileAtomic: (p, c) => { serviceFiles.set(p, c); return Promise.resolve(); },
      readFileIfExists: (p) => Promise.resolve(serviceFiles.get(p) ?? null),
      removeFileIfExists: () => Promise.resolve(false),
      fileExists: (p) => Promise.resolve(serviceFiles.has(p) || existsSync(p)),
      fetchImpl: (req) => globalThis.fetch(req),
      sleep: () => Promise.resolve(), nowMs: () => 0,
    },
  });
  const cfg = await resolveCliConfig(deps);
  if (!cfg.ok) throw new Error("expected config ok");
  // Seed unit under the derived isolated service path
  const { resolveServiceFiles, resolveServiceIdentity } = await import("../system-service/service-spec.ts");
  const idRes = resolveServiceIdentity({ isolated: true, orcaHome: sb.orcaHome });
  if (!idRes.ok) throw new Error("id");
  const unitPath = resolveServiceFiles({ platform: "linux", homeDir: sb.home, env: sb.env, stateDir: cfg.config.paths.stateDir, identity: idRes.identity }).serviceFile;
  serviceFiles.set(unitPath, `[Service]\nEnvironmentFile=${envFile}\nExecStart=/usr/bin/node /old/index.ts\n`);

  const report = await executeSetupAdopt({
    env: sb.env, homeDir: sb.home, config: cfg.config,
    adapter: deps.serviceAdapter, translator: deps.translator,
    fromCheckout: join(sb.root, "repo"),
    checkoutBuilder: ({ versionDir }) => {
      mkdirSync(join(versionDir, "bin"), { recursive: true });
      mkdirSync(join(versionDir, "app", "apps", "server", "src"), { recursive: true });
      writeFileSync(join(versionDir, "bin", "node"), "#!/bin/sh\necho v26\n", "utf8");
      chmodSync(join(versionDir, "bin", "node"), 0o755);
      writeFileSync(join(versionDir, "app", "apps", "server", "src", "index.ts"), "export {};\n", "utf8");
      return Promise.resolve({ ok: true, buildId: "build-checkout-1" });
    },
  });
  // Stop failed -> must abort without overwriting DB or writing receipt
  expect(report.ok).toBe(false);
  expect(report.checks[0]?.id).toBe("adopt_stop");
  expect(readlinkSync(join(sb.installPaths.installRoot, "current"))).toBe(join("versions", "checkout-deadbeef1234"));
  expect(lstatSync(sb.installPaths.launcherFile).isSymbolicLink()).toBe(false);
  expect(existsSync(join(sb.installPaths.installRoot, "install-receipt.json"))).toBe(false);
});
