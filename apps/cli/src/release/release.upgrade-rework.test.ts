import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseJson } from "@orca-board/contract";
import {
  computeHighestOfficialReleaseSeq, readInstallReceipt, readUpgradeState,
  resolveInstallPaths, resolveRuntimePaths, rotateUpgradeBeforeBackups,
  writeInstallReceiptAtomic, writeUpgradeStateAtomic,
} from "@orca-board/host-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { resolveCliConfig } from "../config/config.ts";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import type { ServicePlatformAdapter } from "../system-service/service-platform.ts";
import { resolveManagedInstallPaths, resolveServiceFiles, resolveServiceIdentity } from "../system-service/service-spec.ts";
import { stageCheckoutIntoDir, swapStagedDirIntoPlace } from "./setup-adopt-checkout.ts";
import type { ReleaseBuiltinContext } from "./setup-command.ts";
import { executeUpgradeBuiltinWithOptions } from "./upgrade-command.ts";

const tempDirs: string[] = [];
const ORCH_REL = join("app", "packages", "host-runtime", "src", "config", "orchestration-tables.toml");
const MetaSchema = z.object({ buildId: z.string(), releaseSeq: z.number().nullable() });
const FullMetaSchema = z.looseObject({ version: z.string(), releaseSeq: z.number().nullable(), commitSha: z.string(), buildId: z.string() });
const noTailscale = () => Promise.resolve({ ok: false as const, kind: "not_installed" as const, detail: "none" });
const okCmd = (stdout = "") => Promise.resolve({ exitCode: 0, stdout, stderr: "", timedOut: false, spawnErrorCode: null });

afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function createSandbox() {
  const root = mkdtempSync(join(tmpdir(), "orca-rework-unit-"));
  tempDirs.push(root);
  const [home, orcaHome] = [join(root, "home"), join(root, "orca-home")];
  const env: Record<string, string> = { HOME: home, ORCA_HOME: orcaHome, ORCA_ISOLATED_RUN: "1", ORCA_LANG: "en", PATH: "/usr/bin:/bin" };
  const [installPaths, rt] = [resolveInstallPaths({ env, homeDir: home }), resolveRuntimePaths({ env, homeDir: home })];
  env["ORCA_INSTALL_ROOT"] = installPaths.installRoot;
  for (const d of [home, rt.dataDir, rt.stateDir, rt.configDir, rt.backupsDir, rt.logDir, installPaths.binDir, installPaths.shimsDir]) mkdirSync(d, { recursive: true });
  return { root, home, orcaHome, env, installPaths, rt };
}

function writeMinimalNodeAndServer(dir: string): void {
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "app", "apps", "server", "src"), { recursive: true });
  writeFileSync(join(dir, "bin", "node"), "#!/bin/sh\necho v26.1.0\n", { mode: 0o755 });
  chmodSync(join(dir, "bin", "node"), 0o755);
  writeFileSync(join(dir, "app", "apps", "server", "src", "index.ts"), "export {};\n", "utf8");
}

function seedVersion(installRoot: string, version: string, buildId: string, seq: number | null): void {
  const dir = join(installRoot, "versions", version);
  writeMinimalNodeAndServer(dir);
  mkdirSync(join(dir, "app", "apps", "board", "dist", "assets"), { recursive: true });
  mkdirSync(join(dir, ORCH_REL, ".."), { recursive: true });
  const script = `main-${version}.js`;
  writeFileSync(join(dir, "app", "apps", "board", "dist", "index.html"), `<html><script type="module" src="/assets/${script}"></script></html>`, "utf8");
  writeFileSync(join(dir, "app", "apps", "board", "dist", "assets", script), "export {};\n", "utf8");
  writeFileSync(join(dir, ORCH_REL), '[roles.lead]\nmodel = "claude-opus-4-5"\n', "utf8");
  const meta = { schemaVersion: 1, version, releaseSeq: seq, tag: `v${version}`, target: "linux-x64", commitSha: "a".repeat(40), nodeVersion: "26.1.0", builtAt: "2026-12-19T00:00:00.000Z", buildId };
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

function handleMockCommand(svc: FakeSvc, bin: string, args: readonly string[]) {
  const cmd = `${bin} ${args.join(" ")}`;
  if (args[0] === "--version" && bin.endsWith("/bin/node")) return okCmd("v26.1.0\n");
  if (cmd.includes("is-inside-work-tree")) return okCmd("true\n");
  if (cmd.includes("status --porcelain") || cmd.includes("merge-base --is-ancestor")) return okCmd("");
  if (cmd.includes("rev-parse --short=12")) return okCmd("abcdef012345\n");
  if (cmd.includes("rev-parse HEAD")) return okCmd(`${"b".repeat(40)}\n`);
  if (cmd.includes("systemctl --user stop")) { svc.stops += 1; svc.running = false; return okCmd(); }
  if (cmd.includes("systemctl --user start") || cmd.includes("systemctl --user restart")) { svc.starts += 1; svc.running = true; svc.pid = 4000 + svc.starts; return okCmd(); }
  if (cmd.includes("systemctl --user show")) {
    return okCmd(`${svc.running ? `LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=${String(svc.pid ?? 0)}\n` : "LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\n"}UnitFileState=enabled\nExecMainStatus=0\n`);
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
  return Promise.resolve(new Response(readFileSync(join(curDir, "app", "apps", "board", "dist", "index.html"), "utf8"), { status: 200, headers: { "content-type": "text/html" } }));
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

function buildUpgradeCtx(sb: ReturnType<typeof createSandbox>, adapter: ServicePlatformAdapter, args: readonly string[], isInteractiveTty: boolean): ReleaseBuiltinContext {
  const deps = createDefaultCliDeps({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home, serviceAdapter: adapter,
    isInteractiveTty, confirmPrompt: () => Promise.resolve(false),
    writeStdout: () => {}, writeStderr: () => {}, runTailscaleCommand: noTailscale,
  });
  return {
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home, args,
    globals: { help: false, version: false }, contractVersion: "v1",
    adapter, runTailscaleCommand: deps.runTailscaleCommand, translator: deps.translator,
    writeStdout: deps.writeStdout, writeStderr: deps.writeStderr,
    isInteractiveTty, confirmPrompt: () => Promise.resolve(false),
    emitJsonStdout: () => {}, emitFailure: (f) => f.exitCode,
    resolveConfig: (ov) => resolveCliConfig({ ...deps, ...ov }),
  };
}

describe("Round-1 review rework regressions: rollback", () => {
  it("prioritizes upgrade-state.json over install-receipt.json and refuses missing backup", async () => {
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
      env: sb.env, homeDir: sb.home, realHomeDir: sb.home, serviceAdapter: adapter,
      writeStdout: () => {}, writeStderr: () => {}, runTailscaleCommand: noTailscale,
    }));
    const startedAt = "2026-12-19T00:00:00.000Z";
    writeUpgradeStateAtomic(sb.rt.stateDir, { phase: "starting", fromVersion: "0.9.0", toVersion: "1.0.0", backupPath: join(sb.rt.backupsDir, "missing.sqlite"), startedAt });
    expect(await runRb()).not.toBe(0);
    expect(svc.stops).toBe(0);
    writeUpgradeStateAtomic(sb.rt.stateDir, { phase: "starting", fromVersion: "0.9.0", toVersion: "1.0.0", backupPath: backup090, startedAt });
    expect(await runRb()).toBe(0);
    expect(readlinkSync(join(sb.installPaths.installRoot, "current"))).toContain("0.9.0");
    expect((await readUpgradeState(sb.rt.stateDir)).ok).toBe(false);
  });
});

describe("Round-1 review rework regressions: tty and backups", () => {
  it("enforces uninstall TTY confirmation, recovers old service on failure, and protects backups", async () => {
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
    let sawTargets = false;
    const declinedCode = await runOrcaCli(["uninstall", "--purge"], createDefaultCliDeps({
      env: sb.env, homeDir: sb.home, realHomeDir: sb.home, serviceAdapter: adapter, isInteractiveTty: true,
      writeStdout: (t) => { outLines.push(t); }, writeStderr: () => {}, runTailscaleCommand: noTailscale,
      confirmPrompt: () => { sawTargets = outLines.join("").includes(sb.rt.dataDir); return Promise.resolve(false); },
    }));
    expect(declinedCode).not.toBe(0);
    expect(sawTargets).toBe(true);
    expect(existsSync(sb.rt.dbFile)).toBe(true);
    chmodSync(sb.rt.backupsDir, 0o500);
    try {
      const ctx = buildUpgradeCtx(sb, adapter, ["--from-checkout", join(sb.root, "repo"), "--yes"], false);
      const errCode = await executeUpgradeBuiltinWithOptions(ctx, ({ versionDir }) => {
        seedVersion(join(versionDir, "..", ".."), "tmp-unused", "build-chk", null);
        return Promise.resolve({ ok: true, buildId: "build-chk" });
      });
      expect(errCode).not.toBe(0);
      expect(svc.running).toBe(true);
    } finally { chmodSync(sb.rt.backupsDir, 0o700); }
    const rRes = await readInstallReceipt(sb.installPaths.installRoot);
    expect(computeHighestOfficialReleaseSeq({ installedMetaSeq: null, receipt: rRes.ok ? rRes.receipt : null })).toBe(9);
    const protectPrev = join(sb.rt.backupsDir, "upgrade-before-0.9.0-2026-12-01T00-00-00-000Z.sqlite");
    writeFileSync(protectPrev, "keep", "utf8");
    for (const i of [2, 3, 4]) writeFileSync(join(sb.rt.backupsDir, `upgrade-before-0.9.0-2026-12-0${String(i)}T00-00-00-000Z.sqlite`), "x", "utf8");
    await rotateUpgradeBeforeBackups({ backupsDir: sb.rt.backupsDir, stateDir: sb.rt.stateDir, installRoot: sb.installPaths.installRoot, extraProtectedPaths: [protectPrev] });
    expect(existsSync(protectPrev)).toBe(true);
  });
});

describe("Round-2 review rework regressions: metadata", () => {
  it("overwrites official-shaped 0.0.0/1 packager metadata in stageCheckoutIntoDir", async () => {
    const sb = createSandbox();
    const svc: FakeSvc = { running: false, pid: null, stops: 0, starts: 0 };
    const adapter = createFakeLinuxAdapter(sb, svc);
    const commitSha = "c".repeat(40);
    const shortSha = commitSha.slice(0, 12);
    const stagingDir = join(sb.installPaths.installRoot, "staging", `checkout-${shortSha}`);
    const res = await stageCheckoutIntoDir({
      checkoutPath: join(sb.root, "repo"), shortSha, commitSha,
      installRoot: sb.installPaths.installRoot, stagingDir, adapter,
      checkoutBuilder: ({ versionDir }) => {
        writeMinimalNodeAndServer(versionDir);
        const officialMeta = { schemaVersion: 1, version: "0.0.0", releaseSeq: 1, tag: "v0.0.0", target: "linux-x64", commitSha: "d".repeat(40), nodeVersion: "26.1.0", builtAt: "2026-12-19T00:00:00.000Z", buildId: "build-official-pack" };
        writeFileSync(join(versionDir, "release-metadata.json"), `${JSON.stringify(officialMeta)}\n`, "utf8");
        return Promise.resolve({ ok: true, buildId: "build-real-checkout" });
      },
    });
    expect(res).toEqual({ ok: true, versionId: `checkout-${shortSha}`, buildId: "build-real-checkout" });
    const written = parseJson(readFileSync(join(stagingDir, "release-metadata.json"), "utf8"), FullMetaSchema);
    expect(written).toMatchObject({ version: `checkout-${shortSha}`, releaseSeq: null, commitSha, buildId: "build-real-checkout" });
  });
});

describe("Round-2 review rework regressions: tty decline", () => {
  it("aborts upgrade and upgrade --rollback without stopping service when TTY prompt is declined", async () => {
    const sb = createSandbox();
    seedVersion(sb.installPaths.installRoot, "0.9.0", "build-090", 9);
    seedVersion(sb.installPaths.installRoot, "1.0.0", "build-100", 10);
    symlinkSync(join("versions", "1.0.0"), join(sb.installPaths.installRoot, "current"));
    seedSqliteAndUnit(sb, "untouched-db");
    const beforeDb = readFileSync(sb.rt.dbFile);
    const backup090 = join(sb.rt.backupsDir, "upgrade-before-0.9.0.sqlite");
    writeFileSync(backup090, "old-backup-bytes", "utf8");
    await writeInstallReceiptAtomic(sb.installPaths.installRoot, {
      installMethod: "official-script", version: "1.0.0", releaseSeq: 10, buildId: "build-100",
      installedAt: "2026-12-19T00:00:00.000Z", previousVersion: "0.9.0", previousBackupPath: backup090,
    });
    const svc: FakeSvc = { running: true, pid: 7001, stops: 0, starts: 0 };
    const adapter = createFakeLinuxAdapter(sb, svc);
    const upCode = await executeUpgradeBuiltinWithOptions(buildUpgradeCtx(sb, adapter, ["--from-checkout", join(sb.root, "repo")], true), ({ versionDir }) => {
      writeMinimalNodeAndServer(versionDir);
      return Promise.resolve({ ok: true, buildId: "build-new-declined" });
    });
    expect(upCode).not.toBe(0);
    expect(svc.stops).toBe(0);
    expect(readlinkSync(join(sb.installPaths.installRoot, "current"))).toContain("1.0.0");
    const rbCode = await runOrcaCli(["upgrade", "--rollback"], createDefaultCliDeps({
      env: sb.env, homeDir: sb.home, realHomeDir: sb.home, serviceAdapter: adapter,
      isInteractiveTty: true, confirmPrompt: () => Promise.resolve(false),
      writeStdout: () => {}, writeStderr: () => {}, runTailscaleCommand: noTailscale,
    }));
    expect(rbCode).not.toBe(0);
    expect(svc.stops).toBe(0);
    expect(readlinkSync(join(sb.installPaths.installRoot, "current"))).toContain("1.0.0");
    expect(Buffer.compare(readFileSync(sb.rt.dbFile), beforeDb)).toBe(0);
  });
});

it("swapStagedDirIntoPlace atomically replaces existing versionDir without trash/tmp leftovers and rolls back on mid-swap failure", () => {
  const sb = createSandbox();
  const versionsDir = join(sb.installPaths.installRoot, "versions");
  const versionDir = join(versionsDir, "checkout-abc123def456");
  const tmpDir = join(versionsDir, ".checkout-abc123def456-new.tmp");
  writeMinimalNodeAndServer(versionDir); writeFileSync(join(versionDir, "marker.txt"), "old-v", "utf8");
  writeMinimalNodeAndServer(tmpDir); writeFileSync(join(tmpDir, "marker.txt"), "new-v", "utf8");
  expect(swapStagedDirIntoPlace(tmpDir, versionDir)).toEqual({ ok: true });
  expect([readFileSync(join(versionDir, "marker.txt"), "utf8"), readdirSync(versionsDir)]).toEqual(["new-v", ["checkout-abc123def456"]]);
  const failTmp = join(versionsDir, ".checkout-abc123def456-fail.tmp");
  writeMinimalNodeAndServer(failTmp); writeFileSync(join(failTmp, "marker.txt"), "broken-v", "utf8");
  let calls = 0;
  const failRes = swapStagedDirIntoPlace(failTmp, versionDir, (from, to) => {
    calls += 1;
    if (calls === 2) throw new Error("EXDEV simulated swap failure");
    renameSync(from, to);
  });
  expect(failRes).toEqual({ ok: false, detail: "EXDEV simulated swap failure" });
  expect([readFileSync(join(versionDir, "marker.txt"), "utf8"), readdirSync(versionsDir).filter((n) => n.includes("-trash-"))]).toEqual(["new-v", []]);
});

it("defaultCheckoutBuilder replaces pre-existing stagingDir without leaving trash or tmp entries", async () => {
  const sb = createSandbox(); const checkoutPath = join(sb.root, "repo");
  mkdirSync(join(checkoutPath, "tools", "release"), { recursive: true });
  writeFileSync(join(checkoutPath, "tools", "release", "release-package.ts"), "// stub\n", "utf8");
  const [commitSha, shortSha, stagingRoot] = ["e".repeat(40), "e".repeat(12), join(sb.installPaths.installRoot, "staging")];
  const stagingDir = join(stagingRoot, `checkout-${shortSha}`);
  writeMinimalNodeAndServer(stagingDir); writeFileSync(join(stagingDir, "marker.txt"), "stale", "utf8");
  const base = createFakeLinuxAdapter(sb, { running: false, pid: null, stops: 0, starts: 0 });
  const adapter: ServicePlatformAdapter = { ...base, runCommand: (bin, args, ms, opts) => {
    const idx = args.indexOf("--stage-dir");
    const out = idx !== -1 ? args[idx + 1] : undefined;
    if (out === undefined) return base.runCommand(bin, args, ms, opts);
    writeMinimalNodeAndServer(out); writeFileSync(join(out, "marker.txt"), "fresh", "utf8");
    const dist = join(out, "app", "apps", "board", "dist");
    mkdirSync(join(dist, "assets"), { recursive: true });
    writeFileSync(join(dist, "index.html"), '<!doctype html><script src="/assets/a.js"></script>', "utf8");
    writeFileSync(join(dist, "assets", "a.js"), "console.log('fresh');\n", "utf8");
    return okCmd("{}");
  } };
  const res = await stageCheckoutIntoDir({ checkoutPath, shortSha, commitSha, installRoot: sb.installPaths.installRoot, stagingDir, adapter });
  expect([res.ok, readFileSync(join(stagingDir, "marker.txt"), "utf8"), readdirSync(stagingRoot)]).toEqual([true, "fresh", [`checkout-${shortSha}`]]);
});
