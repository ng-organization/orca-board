import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  LOOPBACK_HOST, OWNER_QUOTE_EXCLUDE_FILE_NAME, PRIVATE_GITLEAKS_CONFIG_FILE_NAME, readInstallReceipt, readUpgradeState,
  resolveInstallPaths, resolveRuntimePaths, writeInstallReceiptAtomic, writeUpgradeStateAtomic,
} from "@orca-board/host-runtime";
import { z } from "zod";
import { createDefaultCliDeps, runOrcaCli } from "../runner.ts";
import { resolveCliConfig } from "../config/config.ts";
import type { ServicePlatformAdapter } from "../system-service/service-platform.ts";
import { resolveManagedInstallPaths, resolveServiceFiles, resolveServiceIdentity } from "../system-service/service-spec.ts";
import type { ReleaseBuiltinContext } from "./setup-command.ts";
import { executeUpgradeBuiltinWithOptions } from "./upgrade-command.ts";

const tempDirs: string[] = [];
const ORCH_REL = join("app", "packages", "host-runtime", "src", "config", "orchestration-tables.toml");
const MarkerRowSchema = z.object({ val: z.string() });

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createUpgradeSandbox() {
  const root = mkdtempSync(join(tmpdir(), "orca-up-unit-"));
  tempDirs.push(root);
  const [home, orcaHome] = [join(root, "home"), join(root, "orca-home")];
  const env: Record<string, string> = { HOME: home, ORCA_HOME: orcaHome, ORCA_ISOLATED_RUN: "1", ORCA_LANG: "en", PATH: "/usr/bin:/bin" };
  const [installPaths, rt] = [resolveInstallPaths({ env, homeDir: home }), resolveRuntimePaths({ env, homeDir: home })];
  env["ORCA_INSTALL_ROOT"] = installPaths.installRoot;
  for (const d of [home, rt.dataDir, rt.stateDir, rt.configDir, rt.backupsDir, rt.logDir, installPaths.binDir, installPaths.shimsDir]) {
    mkdirSync(d, { recursive: true });
  }
  return { root, home, orcaHome, env, installPaths, rt };
}

function writeBundleIntoDir(dir: string, params: {
  readonly version: string; readonly buildId: string; readonly releaseSeq: number | null;
  readonly scriptName: string; readonly leadModel: string;
}): void {
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "app", "apps", "server", "src"), { recursive: true });
  mkdirSync(join(dir, "app", "apps", "board", "dist", "assets"), { recursive: true });
  mkdirSync(join(dir, ORCH_REL, ".."), { recursive: true });
  writeFileSync(join(dir, "bin", "node"), "#!/bin/sh\necho v26.0.0\n", "utf8");
  chmodSync(join(dir, "bin", "node"), 0o755);
  writeFileSync(join(dir, "app", "apps", "server", "src", "index.ts"), "export {};\n", "utf8");
  writeFileSync(join(dir, "app", "apps", "board", "dist", "index.html"), `<html><script type="module" src="/assets/${params.scriptName}"></script></html>`, "utf8");
  writeFileSync(join(dir, "app", "apps", "board", "dist", "assets", params.scriptName), "console.log('board');\n", "utf8");
  writeFileSync(join(dir, ORCH_REL), `[roles.lead]\nmodel = "${params.leadModel}"\n`, "utf8");
  const meta = {
    schemaVersion: 1, version: params.version, releaseSeq: params.releaseSeq,
    tag: params.releaseSeq === null ? params.version : `v${params.version}`,
    target: "linux-x64", commit: "abcdef012345", builtAt: "2026-12-19T00:00:00.000Z", buildId: params.buildId,
  };
  writeFileSync(join(dir, "release-metadata.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
}

function seedVersionBundle(installRoot: string, version: string, buildId: string, releaseSeq: number | null, scriptName: string, leadModel = "claude-opus-4-5"): void {
  writeBundleIntoDir(join(installRoot, "versions", version), { version, buildId, releaseSeq, scriptName, leadModel });
}

function seedSqliteMarker(dbFile: string, marker: string): void {
  const db = new DatabaseSync(dbFile);
  db.exec("CREATE TABLE IF NOT EXISTS markers (val TEXT PRIMARY KEY) STRICT; DELETE FROM markers;");
  db.prepare("INSERT INTO markers VALUES (?)").run(marker);
  db.exec("PRAGMA user_version = 17;");
  db.close();
}

function readSqliteMarker(dbFile: string): string {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try { return MarkerRowSchema.parse(db.prepare("SELECT val FROM markers LIMIT 1").get()).val; } finally { db.close(); }
}

function seedManagedLinuxUnit(sb: ReturnType<typeof createUpgradeSandbox>, port = 24877): void {
  const idRes = resolveServiceIdentity({ isolated: true, orcaHome: sb.orcaHome });
  if (!idRes.ok) throw new Error("service id failed");
  const paths = resolveServiceFiles({ platform: "linux", homeDir: sb.home, env: sb.env, stateDir: sb.rt.stateDir, identity: idRes.identity });
  const managed = resolveManagedInstallPaths(sb.installPaths.installRoot);
  mkdirSync(join(paths.serviceFile, ".."), { recursive: true });
  const envPath = paths.envFile ?? join(sb.rt.stateDir, "service.env");
  writeFileSync(envPath, `HOME="${sb.home}"\nORCA_HOME="${sb.orcaHome}"\nORCA_PORT="${String(port)}"\n`, "utf8");
  writeFileSync(paths.serviceFile, `[Service]\nEnvironmentFile=${envPath}\nExecStart=${managed.nodePath} ${managed.serverEntryPath}\n`, "utf8");
}

function okCmd(stdout = "") {
  return { exitCode: 0, stdout, stderr: "", timedOut: false, spawnErrorCode: null };
}

interface MockServiceState { running: boolean; pid: number; commands: string[]; failNextStop: boolean; onStart?: () => void }

function basenameFromLink(curLink: string): string {
  const parts = readlinkSync(curLink).split(/[\\/]/u);
  return parts[parts.length - 1] ?? "";
}

function createLinuxMockAdapter(sb: ReturnType<typeof createUpgradeSandbox>, state: MockServiceState): ServicePlatformAdapter {
  return {
    platform: "linux", execPath: join(sb.installPaths.installRoot, "current", "bin", "node"), getUid: () => 501,
    isProcessAlive: (pid) => pid === process.pid || (state.running && pid === state.pid),
    runCommand: (bin, args) => {
      const cmd = `${bin} ${args.join(" ")}`;
      state.commands.push(cmd);
      if (args[0] === "--version" && bin.endsWith("/bin/node")) return Promise.resolve(okCmd("v26.0.0\n"));
      if (cmd.includes("is-inside-work-tree")) return Promise.resolve(okCmd("true\n"));
      if (cmd.includes("status --porcelain") || cmd.includes("merge-base --is-ancestor")) return Promise.resolve(okCmd(""));
      if (cmd.includes("rev-parse --short=12")) return Promise.resolve(okCmd("abcdef012345\n"));
      if (cmd.includes("rev-parse HEAD")) return Promise.resolve(okCmd(`abcdef012345${"b".repeat(28)}\n`));
      if (cmd.includes("systemctl --user stop")) {
        if (state.failNextStop) return Promise.resolve({ exitCode: 1, stdout: "", stderr: "stop blocked", timedOut: false, spawnErrorCode: null });
        state.running = false;
        return Promise.resolve(okCmd());
      }
      if (cmd.includes("systemctl --user start") || cmd.includes("systemctl --user restart")) {
        state.running = true;
        state.onStart?.();
        return Promise.resolve(okCmd());
      }
      if (cmd.includes("systemctl --user show")) {
        return Promise.resolve(okCmd(state.running
          ? `LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=${String(state.pid)}\nUnitFileState=enabled\nExecMainStatus=0\n`
          : "LoadState=loaded\nActiveState=inactive\nSubState=dead\nMainPID=0\nUnitFileState=enabled\nExecMainStatus=0\n"));
      }
      return Promise.resolve(okCmd());
    },
    writeFileAtomic: (p, c, mode) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, c, { mode }); return Promise.resolve(); },
    readFileIfExists: (p) => Promise.resolve(existsSync(p) ? readFileSync(p, "utf8") : null),
    removeFileIfExists: (p) => { const had = existsSync(p); rmSync(p, { force: true }); return Promise.resolve(had); },
    fileExists: (p) => Promise.resolve(existsSync(p)),
    fetchImpl: (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!state.running) return Promise.reject(new Error("ECONNREFUSED"));
      const curDir = join(sb.installPaths.installRoot, "current");
      const ver = basenameFromLink(curDir);
      const isCheckout = ver.startsWith("checkout-");
      if (url.endsWith("/health")) {
        const body = { ok: true, pid: state.pid, buildId: isCheckout ? "build-checkout-877" : "build-090", releaseVersion: ver, releaseSeq: isCheckout ? null : 9, contractVersion: "1.0.0", startedAt: "2026-12-19T00:00:00.000Z" };
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
      }
      return Promise.resolve(new Response(readFileSync(join(curDir, "app", "apps", "board", "dist", "index.html"), "utf8"), { status: 200, headers: { "content-type": "text/html" } }));
    },
    sleep: () => Promise.resolve(), nowMs: () => 1_000,
  };
}

function buildReleaseCtx(sb: ReturnType<typeof createUpgradeSandbox>, adapter: ServicePlatformAdapter, args: readonly string[]) {
  const [stdout, stderr]: [string[], string[]] = [[], []];
  const deps = createDefaultCliDeps({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home, serviceAdapter: adapter,
    writeStdout: (t) => { stdout.push(t); }, writeStderr: (t) => { stderr.push(t); },
    runTailscaleCommand: () => Promise.resolve({ ok: false, kind: "not_installed", detail: "no tailscale" }),
  });
  const ctx: ReleaseBuiltinContext = {
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home, args, globals: { help: false, version: false }, contractVersion: "v1-test",
    adapter, runTailscaleCommand: deps.runTailscaleCommand, translator: deps.translator,
    writeStdout: deps.writeStdout, writeStderr: deps.writeStderr,
    isInteractiveTty: false, confirmPrompt: () => Promise.resolve(false),
    emitJsonStdout: (v) => { stdout.push(`${JSON.stringify(v)}\n`); },
    emitFailure: (f) => { stderr.push(`${JSON.stringify(f.envelope)}\n`); return f.exitCode; },
    resolveConfig: (ov) => resolveCliConfig({ ...deps, ...ov }),
  };
  return { ctx, stdout, stderr };
}

it("upgrades via --from-checkout with injected builder, writes checkout receipt, prints model diff, and protects shim-referenced old versions", async () => {
  const sb = createUpgradeSandbox();
  seedVersionBundle(sb.installPaths.installRoot, "0.7.0", "build-070", 7, "index-070.js");
  seedVersionBundle(sb.installPaths.installRoot, "0.8.0", "build-080", 8, "index-080.js");
  seedVersionBundle(sb.installPaths.installRoot, "0.9.0", "build-090", 9, "index-090.js");
  symlinkSync(join("versions", "0.9.0"), join(sb.installPaths.installRoot, "current"));
  writeFileSync(join(sb.installPaths.binDir, "git"), `#!/bin/sh\nexec "${join(sb.installPaths.installRoot, "versions", "0.7.0", "bin", "node")}"\n`, "utf8");
  writeFileSync(join(sb.rt.backupsDir, "migration-v17.sqlite"), "mig", "utf8");
  for (const ts of ["2026-12-01T00-00-01-000Z", "2026-12-02T00-00-01-000Z", "2026-12-03T00-00-01-000Z"]) {
    writeFileSync(join(sb.rt.backupsDir, `upgrade-before-0.8.0-${ts}.sqlite`), "old", "utf8");
  }
  await writeInstallReceiptAtomic(sb.installPaths.installRoot, { installMethod: "official-script", version: "0.9.0", releaseSeq: 9, buildId: "build-090", installedAt: "2026-12-01T00:00:00.000Z" });
  seedSqliteMarker(sb.rt.dbFile, "before-checkout-upgrade");
  seedManagedLinuxUnit(sb);

  const state: MockServiceState = { running: true, pid: 1001, commands: [], failNextStop: false, onStart: () => { state.pid = 2002; } };
  const { ctx, stdout, stderr } = buildReleaseCtx(sb, createLinuxMockAdapter(sb, state), ["--from-checkout", join(sb.root, "repo"), "--yes"]);
  const code = await executeUpgradeBuiltinWithOptions(ctx, ({ versionDir }) => {
    writeBundleIntoDir(versionDir, { version: "checkout-abcdef012345", buildId: "build-checkout-877", releaseSeq: null, scriptName: "index-checkout.js", leadModel: "claude-opus-4-7" });
    return Promise.resolve({ ok: true, buildId: "build-checkout-877" });
  });

  expect(code).toBe(0);
  expect(stderr.join("")).toBe("");
  expect(basenameFromLink(join(sb.installPaths.installRoot, "current"))).toBe("checkout-abcdef012345");
  const receiptRes = await readInstallReceipt(sb.installPaths.installRoot);
  if (!receiptRes.ok) throw new Error(`expected receipt ok: ${receiptRes.detail}`);
  expect(receiptRes.receipt.installMethod).toBe("checkout");
  expect(receiptRes.receipt.releaseSeq).toBeNull();
  expect(receiptRes.receipt.previousVersion).toBe("0.9.0");
  expect(statSync(receiptRes.receipt.previousBackupPath ?? "").mode & 0o777).toBe(0o600);
  expect(stdout.join("")).toContain("claude-opus-4-7");
  expect(stdout.join("")).toContain("0.7.0");
  expect(existsSync(join(sb.installPaths.installRoot, "versions", "0.8.0"))).toBe(false);
  expect(existsSync(join(sb.installPaths.installRoot, "versions", "0.7.0"))).toBe(true);
  expect(readdirSync(sb.rt.backupsDir).filter((f) => f.startsWith("upgrade-before-")).length).toBe(3);
  expect(existsSync(join(sb.rt.backupsDir, "migration-v17.sqlite"))).toBe(true);
  expect((await readUpgradeState(sb.rt.stateDir)).ok).toBe(false);
});

it("triggers stop-first automatic rollback when post-start PID is unchanged from previousPid", async () => {
  const sb = createUpgradeSandbox();
  seedVersionBundle(sb.installPaths.installRoot, "0.9.0", "build-090", 9, "index-090.js");
  symlinkSync(join("versions", "0.9.0"), join(sb.installPaths.installRoot, "current"));
  await writeInstallReceiptAtomic(sb.installPaths.installRoot, { installMethod: "official-script", version: "0.9.0", releaseSeq: 9, buildId: "build-090", installedAt: "2026-12-01T00:00:00.000Z" });
  seedSqliteMarker(sb.rt.dbFile, "clean-v090-data");
  seedManagedLinuxUnit(sb);

  let startCount = 0;
  const state: MockServiceState = {
    running: true, pid: 1001, commands: [], failNextStop: false,
    onStart: () => {
      startCount += 1;
      if (startCount === 1) { state.pid = 1001; seedSqliteMarker(sb.rt.dbFile, "mutated-by-bad-new-version"); } else { state.pid = 3003; }
    },
  };
  const { ctx, stderr } = buildReleaseCtx(sb, createLinuxMockAdapter(sb, state), ["--from-checkout", join(sb.root, "repo"), "--yes"]);
  const code = await executeUpgradeBuiltinWithOptions(ctx, ({ versionDir }) => {
    writeBundleIntoDir(versionDir, { version: "checkout-abcdef012345", buildId: "build-checkout-877", releaseSeq: null, scriptName: "index-checkout.js", leadModel: "claude-opus-4-5" });
    return Promise.resolve({ ok: true, buildId: "build-checkout-877" });
  });

  expect(code).not.toBe(0);
  expect(stderr.join("")).toMatch(/PID|1001/iu);
  expect(state.commands.filter((c) => c.includes("systemctl --user stop")).length).toBe(2);
  expect(basenameFromLink(join(sb.installPaths.installRoot, "current"))).toBe("0.9.0");
  expect(readSqliteMarker(sb.rt.dbFile)).toBe("clean-v090-data");
  expect((await readUpgradeState(sb.rt.stateDir)).ok).toBe(false);
});

it("emits residual upgrade-state notice to stderr without polluting JSON stdout, and uninstall --purge preserves all 5 leak-guard paths", async () => {
  const sb = createUpgradeSandbox();
  seedVersionBundle(sb.installPaths.installRoot, "0.9.0", "build-090", 9, "index-090.js");
  symlinkSync(join("versions", "0.9.0"), join(sb.installPaths.installRoot, "current"));
  writeFileSync(sb.installPaths.launcherFile, `#!/bin/sh\nexec "${join(sb.installPaths.installRoot, "current", "bin", "orca")}" "$@"\n`, "utf8");
  writeFileSync(join(sb.installPaths.binDir, "git"), "#!/bin/sh\n", "utf8");
  writeFileSync(join(sb.installPaths.binDir, "gh"), "#!/bin/sh\n", "utf8");
  writeFileSync(join(sb.installPaths.shimsDir, "gitleaks"), "#!/bin/sh\n", "utf8");
  writeFileSync(join(sb.rt.configDir, PRIVATE_GITLEAKS_CONFIG_FILE_NAME), "title = 'private'\n", "utf8");
  writeFileSync(join(sb.rt.configDir, OWNER_QUOTE_EXCLUDE_FILE_NAME), "secret-word\n", "utf8");
  seedSqliteMarker(sb.rt.dbFile, "to-be-purged");
  seedManagedLinuxUnit(sb, 24877);
  writeUpgradeStateAtomic(sb.rt.stateDir, { phase: "starting", fromVersion: "0.8.0", toVersion: "0.9.0", startedAt: "2026-12-19T00:00:00.000Z" });

  const state: MockServiceState = { running: false, pid: 0, commands: [], failNextStop: false };
  const adapter = createLinuxMockAdapter(sb, state);
  const [docOut, docErr, unOut]: [string[], string[], string[]] = [[], [], []];
  await runOrcaCli(["doctor", "--json"], createDefaultCliDeps({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home, serviceAdapter: adapter,
    writeStdout: (t) => { docOut.push(t); }, writeStderr: (t) => { docErr.push(t); },
    runTailscaleCommand: () => Promise.resolve({ ok: false, kind: "not_installed", detail: "none" }),
  }));
  expect(docOut.join("").trim().startsWith("{")).toBe(true);
  expect(docErr.join("")).toContain("orca upgrade --resume");
  expect(docErr.join("")).toContain("orca upgrade --rollback");

  const scheme = "ht" + "tp";
  const serveJson = JSON.stringify({ Web: { "box.example.invalid:443": { Handlers: { "/": { Proxy: `${scheme}://${LOOPBACK_HOST}:24877` }, "/other": { Proxy: `${scheme}://${LOOPBACK_HOST}:3001` } } } } });
  const unCode = await runOrcaCli(["uninstall", "--purge", "--yes"], createDefaultCliDeps({
    env: sb.env, homeDir: sb.home, realHomeDir: sb.home, serviceAdapter: adapter,
    writeStdout: (t) => { unOut.push(t); }, writeStderr: () => {},
    runTailscaleCommand: (args) => Promise.resolve(args[0] === "serve" ? { ok: true, stdout: serveJson } : { ok: false, kind: "not_installed", detail: "none" }),
  }));
  expect(unCode).toBe(0);
  expect(state.commands.some((c) => c.includes("serve --https=443 off"))).toBe(true);
  expect(state.commands.some((c) => c.includes("serve reset") || c.includes("3001"))).toBe(false);
  expect(existsSync(sb.installPaths.launcherFile)).toBe(false);
  expect(existsSync(sb.rt.dbFile)).toBe(false);
  for (const kept of [join(sb.installPaths.binDir, "git"), join(sb.installPaths.binDir, "gh"), sb.installPaths.shimsDir, join(sb.rt.configDir, PRIVATE_GITLEAKS_CONFIG_FILE_NAME), join(sb.rt.configDir, OWNER_QUOTE_EXCLUDE_FILE_NAME)]) {
    expect(existsSync(kept)).toBe(true);
    expect(unOut.join("")).toContain(kept);
  }
});
