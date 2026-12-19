import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readlinkSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseJson } from "@orca-board/contract";
import {
  REQUIRED_SNAPSHOT_FILES, computeHighestOfficialReleaseSeq, computeSnapshotDigest,
  installShimsFromSnapshot, readInstallReceipt, readUpgradeState, resolveInstallPaths,
  resolveRuntimePaths, rotateUpgradeBeforeBackups, writeInstallReceiptAtomic,
  writeUpgradeStateAtomic, type GitLauncherFastPathPolicy,
} from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { resolveCliConfig } from "../config/config.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import type { ServicePlatformAdapter } from "../system-service/service-platform.ts";
import { resolveManagedInstallPaths, resolveServiceFiles, resolveServiceIdentity } from "../system-service/service-spec.ts";
import type { ReleaseBuiltinContext } from "./setup-command.ts";
import { executeUpgradeBuiltinWithOptions } from "./upgrade-command.ts";

const tempDirs: string[] = [];
const ORCH_REL = join("app", "packages", "host-runtime", "src", "config", "orchestration-tables.toml");
const MetaSchema = z.object({ buildId: z.string(), releaseSeq: z.number().nullable() });
const MIN_POLICY: GitLauncherFastPathPolicy = {
  deniedEnvKeys: new Set<string>(), envWhitelist: new Set<string>(),
  globalValueFlags: new Set<string>(), globalExitFlags: new Set<string>(),
  globalBooleanFlags: new Set<string>(), globalEqualsFlags: new Set<string>(),
  revParseFlags: new Set<string>(),
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createSandbox() {
  const root = mkdtempSync(join(tmpdir(), "orca-rework-unit-"));
  tempDirs.push(root);
  const [home, orcaHome] = [join(root, "home"), join(root, "orca-home")];
  const env: Record<string, string> = {
    HOME: home, ORCA_HOME: orcaHome, ORCA_ISOLATED_RUN: "1", ORCA_LANG: "en", PATH: "/usr/bin:/bin",
  };
  const [installPaths, rt] = [resolveInstallPaths({ env, homeDir: home }), resolveRuntimePaths({ env, homeDir: home })];
  env["ORCA_INSTALL_ROOT"] = installPaths.installRoot;
  for (const d of [home, rt.dataDir, rt.stateDir, rt.configDir, rt.backupsDir, rt.logDir, installPaths.binDir, installPaths.shimsDir]) {
    mkdirSync(d, { recursive: true });
  }
  return { root, home, orcaHome, env, installPaths, rt };
}

function seedVersion(installRoot: string, version: string, buildId: string, seq: number | null): void {
  const dir = join(installRoot, "versions", version);
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "app", "apps", "server", "src"), { recursive: true });
  mkdirSync(join(dir, "app", "apps", "board", "dist", "assets"), { recursive: true });
  mkdirSync(join(dir, ORCH_REL, ".."), { recursive: true });
  writeFileSync(join(dir, "bin", "node"), "#!/bin/sh\necho v26.1.0\n", { mode: 0o755 });
  chmodSync(join(dir, "bin", "node"), 0o755);
  writeFileSync(join(dir, "app", "apps", "server", "src", "index.ts"), "export {};\n", "utf8");
  const script = `main-${version}.js`;
  writeFileSync(join(dir, "app", "apps", "board", "dist", "index.html"), `<html><script type="module" src="/assets/${script}"></script></html>`, "utf8");
  writeFileSync(join(dir, "app", "apps", "board", "dist", "assets", script), "export {};\n", "utf8");
  writeFileSync(join(dir, ORCH_REL), '[roles.lead]\nmodel = "claude-opus-4-5"\n', "utf8");
  const meta = {
    schemaVersion: 1, version, releaseSeq: seq, tag: `v${version}`,
    target: "linux-x64", commitSha: "a".repeat(40), nodeVersion: "26.1.0",
    builtAt: "2026-12-19T00:00:00.000Z", buildId,
  };
  writeFileSync(join(dir, "release-metadata.json"), `${JSON.stringify(meta)}\n`, "utf8");
}

function seedSqliteAndUnit(sb: ReturnType<typeof createSandbox>, marker: string): void {
  const db = new DatabaseSync(sb.rt.dbFile);
  db.exec("CREATE TABLE IF NOT EXISTS notes (v TEXT PRIMARY KEY); DELETE FROM notes;");
  db.prepare("INSERT INTO notes VALUES (?)").run(marker);
  db.exec("PRAGMA user_version = 17;");
  db.close();
  const idRes = resolveServiceIdentity({ isolated: true, orcaHome: sb.orcaHome });
  if (!idRes.ok) throw new Error("bad id");
  const paths = resolveServiceFiles({ platform: "linux", homeDir: sb.home, env: sb.env, stateDir: sb.rt.stateDir, identity: idRes.identity });
  const managed = resolveManagedInstallPaths(sb.installPaths.installRoot);
  mkdirSync(join(paths.serviceFile, ".."), { recursive: true });
  const envPath = paths.envFile ?? join(sb.rt.stateDir, "service.env");
  writeFileSync(envPath, `HOME="${sb.home}"\nORCA_HOME="${sb.orcaHome}"\nORCA_PORT="24881"\n`, "utf8");
  writeFileSync(paths.serviceFile, `[Service]\nEnvironmentFile=${envPath}\nExecStart=${managed.nodePath} ${managed.serverEntryPath}\n`, "utf8");
}

interface FakeSvc { running: boolean; pid: number | null; stops: number; starts: number }

const okCmd = (stdout = "") => Promise.resolve({ exitCode: 0, stdout, stderr: "", timedOut: false, spawnErrorCode: null });

function handleMockCommand(svc: FakeSvc, bin: string, args: readonly string[]) {
  const cmd = `${bin} ${args.join(" ")}`;
  if (args[0] === "--version" && bin.endsWith("/bin/node")) return okCmd("v26.1.0\n");
  if (cmd.includes("is-inside-work-tree")) return okCmd("true\n");
  if (cmd.includes("status --porcelain") || cmd.includes("merge-base --is-ancestor")) return okCmd("");
  if (cmd.includes("rev-parse --short=12")) return okCmd("abcdef012345\n");
  if (cmd.includes("rev-parse HEAD")) return okCmd(`${"b".repeat(40)}\n`);
  if (cmd.includes("systemctl --user stop")) { svc.stops += 1; svc.running = false; return okCmd(); }
  if (cmd.includes("systemctl --user start") || cmd.includes("systemctl --user restart")) {
    svc.starts += 1; svc.running = true; svc.pid = 4000 + svc.starts; return okCmd();
  }
  if (cmd.includes("systemctl --user show")) {
    return okCmd(svc.running
      ? `LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=${String(svc.pid ?? 0)}\nUnitFileState=enabled\nExecMainStatus=0\n`
      : "LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\nUnitFileState=enabled\nExecMainStatus=0\n");
  }
  return okCmd();
}

function handleMockFetch(sb: ReturnType<typeof createSandbox>, svc: FakeSvc, input: Request | URL | string): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  if (!svc.running) return Promise.reject(new Error("ECONNREFUSED"));
  const curDir = join(sb.installPaths.installRoot, "current");
  const ver = readlinkSync(curDir).split(/[\\/]/u).at(-1) ?? "";
  const meta = parseJson(readFileSync(join(curDir, "release-metadata.json"), "utf8"), MetaSchema);
  if (url.endsWith("/health")) {
    const body = { ok: true, pid: svc.pid, buildId: meta.buildId, releaseVersion: ver, releaseSeq: meta.releaseSeq, contractVersion: "1.0.0", startedAt: "2026-12-19T00:00:00.000Z" };
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
  }
  const html = readFileSync(join(curDir, "app", "apps", "board", "dist", "index.html"), "utf8");
  return Promise.resolve(new Response(html, { status: 200, headers: { "content-type": "text/html" } }));
}

function createFakeLinuxAdapter(sb: ReturnType<typeof createSandbox>, svc: FakeSvc): ServicePlatformAdapter {
  return {
    platform: "linux", execPath: join(sb.installPaths.installRoot, "current", "bin", "node"), getUid: () => 501,
    isProcessAlive: (pid) => pid === process.pid || (svc.running && pid === svc.pid),
    runCommand: (bin, args) => handleMockCommand(svc, bin, args),
    writeFileAtomic: (p, c, mode) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, c, { mode }); return Promise.resolve(); },
    readFileIfExists: (p) => Promise.resolve(existsSync(p) ? readFileSync(p, "utf8") : null),
    removeFileIfExists: (p) => { rmSync(p, { force: true }); return Promise.resolve(true); },
    fileExists: (p) => Promise.resolve(existsSync(p)),
    fetchImpl: (input) => handleMockFetch(sb, svc, input),
    sleep: () => Promise.resolve(), nowMs: () => 2_000,
  };
}

async function prepareShimSnapshot(sb: ReturnType<typeof createSandbox>) {
  const snapSrc = join(sb.root, "snap-src");
  for (const rel of REQUIRED_SNAPSHOT_FILES) {
    mkdirSync(join(snapSrc, rel, ".."), { recursive: true });
    writeFileSync(join(snapSrc, rel), `// ${rel}\n`, "utf8");
  }
  const baseDigest = await computeSnapshotDigest(snapSrc);
  if (!baseDigest.ok) throw new Error(baseDigest.reason);
  writeFileSync(join(snapSrc, "manifest.json"), `${JSON.stringify({ version: "v1-shim", digest: baseDigest.digest, files: REQUIRED_SNAPSHOT_FILES })}\n`, "utf8");
  const fakeNode = join(sb.root, "bundled-node");
  writeFileSync(fakeNode, "#!/bin/sh\necho v26.1.0\n", { mode: 0o755 });
  const fakeGit = join(sb.root, "sys-bin", "git");
  mkdirSync(join(fakeGit, ".."), { recursive: true });
  writeFileSync(fakeGit, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return { snapSrc, fakeNode, envPath: join(fakeGit, "..") };
}

function buildPostStopFailureCtx(sb: ReturnType<typeof createSandbox>, adapter: ServicePlatformAdapter): ReleaseBuiltinContext {
  const deps = createDefaultCliDeps({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home, serviceAdapter: adapter,
    writeStdout: () => {}, writeStderr: () => {},
    runTailscaleCommand: () => Promise.resolve({ ok: false, kind: "not_installed", detail: "none" }),
  });
  return {
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home,
    args: ["--from-checkout", join(sb.root, "repo"), "--yes"],
    globals: { help: false, version: false }, contractVersion: "v1",
    adapter, runTailscaleCommand: deps.runTailscaleCommand, translator: deps.translator,
    writeStdout: deps.writeStdout, writeStderr: deps.writeStderr,
    isInteractiveTty: false, confirmPrompt: () => Promise.resolve(false),
    emitJsonStdout: () => {}, emitFailure: (f) => f.exitCode,
    resolveConfig: (ov) => resolveCliConfig({ ...deps, ...ov }),
  };
}

describe("Round-1 review rework regressions", () => {
  it("installs <shimsDir>/runtime/node via hardlink or copy fallback and folds nodeVersion into shim digest", async () => {
    const sb = createSandbox();
    const { snapSrc, fakeNode, envPath } = await prepareShimSnapshot(sb);
    const common = {
      snapshotSourceDir: snapSrc, gitleaksSourcePath: null, installRoot: sb.installPaths.installRoot,
      binDir: sb.installPaths.binDir, shimsDir: sb.installPaths.shimsDir,
      privateConfigPath: join(sb.rt.configDir, "gitleaks-private.toml"),
      fastPathPolicy: MIN_POLICY, nodeSourcePath: fakeNode, envPath,
    };
    const r1 = await installShimsFromSnapshot({ ...common, nodeVersion: "26.1.0" });
    expect(r1.nodeBinPath).toBe(join(sb.installPaths.shimsDir, "runtime", "node"));
    expect(statSync(r1.nodeBinPath).ino).toBe(statSync(fakeNode).ino);
    expect(readFileSync(r1.gitShimPath, "utf8")).toContain(r1.nodeBinPath);
    expect(readFileSync(r1.ghShimPath, "utf8")).toContain(`ORCA_BOARD_NODE_BIN='${r1.nodeBinPath}'`);
    const r2 = await installShimsFromSnapshot({ ...common, nodeVersion: "26.2.0", forceCopyNode: true });
    expect(r2.changed).toBe(true);
    expect(r2.digest).not.toBe(r1.digest);
    expect(statSync(r2.nodeBinPath).ino).not.toBe(statSync(fakeNode).ino);
  });

  it("prioritizes upgrade-state.json over install-receipt.json during manual rollback and refuses missing backup before stopping service", async () => {
    const sb = createSandbox();
    seedVersion(sb.installPaths.installRoot, "0.8.0", "build-080", 8);
    seedVersion(sb.installPaths.installRoot, "0.9.0", "build-090", 9);
    seedVersion(sb.installPaths.installRoot, "1.0.0", "build-100", 10);
    symlinkSync(join("versions", "1.0.0"), join(sb.installPaths.installRoot, "current"));
    seedSqliteAndUnit(sb, "live-100");
    const backup090 = join(sb.rt.backupsDir, "upgrade-before-0.9.0.sqlite");
    writeFileSync(backup090, readFileSync(sb.rt.dbFile));
    seedSqliteAndUnit(sb, "mutated-100");
    await writeInstallReceiptAtomic(sb.installPaths.installRoot, {
      installMethod: "official-script", version: "0.9.0", releaseSeq: 9, buildId: "build-090",
      installedAt: "2026-12-19T00:00:00.000Z", previousVersion: "0.8.0", previousBackupPath: join(sb.rt.backupsDir, "missing-080.sqlite"),
    });
    const svc: FakeSvc = { running: true, pid: 5001, stops: 0, starts: 0 };
    const adapter = createFakeLinuxAdapter(sb, svc);
    const runRb = () => runOrcaCli(["upgrade", "--rollback", "--yes"], createDefaultCliDeps({
      env: sb.env, homeDir: sb.home, realHomeDir: sb.home, serviceAdapter: adapter, writeStdout: () => {}, writeStderr: () => {},
      runTailscaleCommand: () => Promise.resolve({ ok: false, kind: "not_installed", detail: "none" }),
    }));
    writeUpgradeStateAtomic(sb.rt.stateDir, { phase: "starting", fromVersion: "0.9.0", toVersion: "1.0.0", backupPath: join(sb.rt.backupsDir, "does-not-exist.sqlite"), startedAt: "2026-12-19T00:00:00.000Z" });
    expect(await runRb()).not.toBe(0);
    expect(svc.stops).toBe(0);
    writeUpgradeStateAtomic(sb.rt.stateDir, { phase: "starting", fromVersion: "0.9.0", toVersion: "1.0.0", backupPath: backup090, startedAt: "2026-12-19T00:00:00.000Z" });
    expect(await runRb()).toBe(0);
    expect(readlinkSync(join(sb.installPaths.installRoot, "current"))).toContain("0.9.0");
    expect((await readUpgradeState(sb.rt.stateDir)).ok).toBe(false);
  });
});

describe("Round-1 review rework regressions: tty and recovery", () => {
  it("enforces interactive TTY confirmation, recovers old service on post-stop failure, and protects backups", async () => {
    const sb = createSandbox();
    seedVersion(sb.installPaths.installRoot, "0.9.0", "build-090", 9);
    symlinkSync(join("versions", "0.9.0"), join(sb.installPaths.installRoot, "current"));
    seedSqliteAndUnit(sb, "initial");
    await writeInstallReceiptAtomic(sb.installPaths.installRoot, {
      installMethod: "official-script", version: "0.9.0", releaseSeq: 9, lastOfficialReleaseSeq: 9, buildId: "build-090", installedAt: "2026-12-19T00:00:00.000Z",
    });
    const svc: FakeSvc = { running: true, pid: 6001, stops: 0, starts: 0 };
    const adapter = createFakeLinuxAdapter(sb, svc);
    const outLines: string[] = [];
    let sawTargetsBeforePrompt = false;
    const declinedCode = await runOrcaCli(["uninstall", "--purge"], createDefaultCliDeps({
      env: sb.env, homeDir: sb.home, realHomeDir: sb.home, serviceAdapter: adapter, isInteractiveTty: true,
      writeStdout: (t) => { outLines.push(t); }, writeStderr: () => {},
      confirmPrompt: () => { sawTargetsBeforePrompt = outLines.join("").includes(sb.rt.dataDir); return Promise.resolve(false); },
      runTailscaleCommand: () => Promise.resolve({ ok: false, kind: "not_installed", detail: "none" }),
    }));
    expect(declinedCode).not.toBe(0);
    expect(sawTargetsBeforePrompt).toBe(true);
    expect(existsSync(sb.rt.dbFile)).toBe(true);
    chmodSync(sb.rt.backupsDir, 0o500);
    try {
      const errCode = await executeUpgradeBuiltinWithOptions(buildPostStopFailureCtx(sb, adapter), ({ versionDir }) => {
        seedVersion(join(versionDir, "..", ".."), "tmp-unused", "build-chk", null);
        return Promise.resolve({ ok: true, buildId: "build-chk" });
      });
      expect(errCode).not.toBe(0);
      expect(svc.running).toBe(true);
    } finally {
      chmodSync(sb.rt.backupsDir, 0o700);
    }
    const rRes = await readInstallReceipt(sb.installPaths.installRoot);
    expect(computeHighestOfficialReleaseSeq({ installedMetaSeq: null, receipt: rRes.ok ? rRes.receipt : null })).toBe(9);
    const protectPrev = join(sb.rt.backupsDir, "upgrade-before-0.9.0-2026-12-01T00-00-00-000Z.sqlite");
    writeFileSync(protectPrev, "keep", "utf8");
    for (const i of [2, 3, 4]) writeFileSync(join(sb.rt.backupsDir, `upgrade-before-0.9.0-2026-12-0${String(i)}T00-00-00-000Z.sqlite`), "x", "utf8");
    await rotateUpgradeBeforeBackups({ backupsDir: sb.rt.backupsDir, stateDir: sb.rt.stateDir, installRoot: sb.installPaths.installRoot, extraProtectedPaths: [protectPrev] });
    expect(existsSync(protectPrev)).toBe(true);
  });
});
