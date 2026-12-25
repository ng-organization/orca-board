import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { lstat, readlink, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { HC_SESSION_ENV, XDG_RUNTIME_DIR_ENV, XDG_STATE_HOME_ENV } from "@orca-board/host-runtime";
import { build as viteBuild } from "vite";
import { assertSafeOwnedRuntimeDir, cleanSafeOwnedRuntimeDir, ensureSafeOwnedRuntimeDir, stopHerdrCoreSession } from "./real-verify-hc.ts";
import {
  TERMINATE_GRACE_MS, checkVerifyProcessState, findDirectChildPid, formatListedInstanceLine, instanceRecordPath,
  isPortListening, listVerifyInstances, readInstanceRecordStatus, readProcessStartTime,
  removeInstanceRecord, stopRecordedInstanceProcesses, sweepStaleInstances, withDiscoveredServerPid,
  writeInstanceRecord, type InstanceRecord,
} from "./real-verify-instances.ts";
import { buildBoardUnlessFresh } from "./real-verify-board-build.ts";
import { VERIFY_CACHE_SUBDIR, planRealVerifyRun, type RealVerifyPlan } from "./real-verify-plan.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const BOARD_ROOT = resolve(REPO_ROOT, "apps", "board");
const CLI_BIN_PATH = resolve(REPO_ROOT, "apps", "cli", "src", "bin.ts");
const FORWARD_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
const PORT_RELEASE_TIMEOUT_MS = 3_000;
const PORT_POLL_MS = 50;
const SERVER_DISCOVERY_POLL_MS = 100;
const SERVER_DISCOVERY_MAX_POLLS = 150;

const isErrorCode = (err: unknown, code: string): boolean => err instanceof Error && "code" in err && err.code === code;
type CleanTargetCheck = { readonly ok: true; readonly exists: boolean } | { readonly ok: false; readonly reason: string };

async function readSymlinkTarget(linkPath: string): Promise<string> {
  try {
    return await readlink(linkPath);
  } catch (err: unknown) {
    if (err instanceof Error) return "<unreadable>";
    throw err;
  }
}

async function resolveSafeVerifyRoot(
  verifyRoot: string,
): Promise<{ readonly ok: true; readonly realRoot: string | null } | { readonly ok: false; readonly reason: string }> {
  try {
    const rootStat = await lstat(verifyRoot);
    if (rootStat.isSymbolicLink()) {
      return { ok: false, reason: `Refused --clean: "${verifyRoot}" (${VERIFY_CACHE_SUBDIR}) is a symbolic link (symlink -> "${await readSymlinkTarget(verifyRoot)}").` };
    }
    return { ok: true, realRoot: await realpath(verifyRoot) };
  } catch (err: unknown) {
    if (isErrorCode(err, "ENOENT")) return { ok: true, realRoot: null };
    throw err;
  }
}

async function assertSafeCleanTarget(
  plan: Pick<RealVerifyPlan, "verifyRoot" | "instanceDir" | "instanceName">,
): Promise<CleanTargetCheck> {
  if (dirname(plan.instanceDir) !== plan.verifyRoot || !plan.instanceDir.startsWith(`${plan.verifyRoot}${sep}`)) {
    return { ok: false, reason: `Refused --clean for --instance "${plan.instanceName}": target is outside ${VERIFY_CACHE_SUBDIR}.` };
  }
  const rootCheck = await resolveSafeVerifyRoot(plan.verifyRoot);
  if (!rootCheck.ok || rootCheck.realRoot === null) return rootCheck.ok ? { ok: true, exists: false } : rootCheck;
  let dirStat;
  try {
    dirStat = await lstat(plan.instanceDir);
  } catch (err: unknown) {
    if (isErrorCode(err, "ENOENT")) return { ok: true, exists: false };
    throw err;
  }
  if (dirStat.isSymbolicLink()) {
    return { ok: false, reason: `Refused --clean for --instance "${plan.instanceName}": "${plan.instanceDir}" is a symbolic link (symlink -> "${await readSymlinkTarget(plan.instanceDir)}") outside ${VERIFY_CACHE_SUBDIR}.` };
  }
  const realTarget = await realpath(plan.instanceDir);
  if (dirname(realTarget) !== rootCheck.realRoot || !realTarget.startsWith(`${rootCheck.realRoot}${sep}`)) {
    return { ok: false, reason: `Refused --clean for --instance "${plan.instanceName}": resolved path "${realTarget}" is outside ${VERIFY_CACHE_SUBDIR}.` };
  }
  return { ok: true, exists: true };
}

function isForegroundServe(orcaArgs: readonly string[]): boolean {
  return !orcaArgs.some((arg) => arg === "-h" || arg === "--help") && orcaArgs[0] === "serve";
}

interface TrackedPids {
  readonly pidStartTime: string | null;
  readonly cliPid: number | null;
  readonly cliStartTime: string | null;
  readonly serverPid: number | null;
  readonly serverStartTime: string | null;
}

function buildInstanceRecord(plan: RealVerifyPlan, startedAt: string, pids: TrackedPids): InstanceRecord {
  return {
    instanceName: plan.instanceName,
    hcSession: plan.hcSession,
    pid: process.pid,
    cliPid: pids.cliPid,
    cwd: process.cwd(),
    ownedRuntimeDir: plan.ownedRuntimeDir,
    xdgStateHome: plan.verifyEnv[XDG_STATE_HOME_ENV] ?? null,
    xdgRuntimeDir: plan.verifyEnv[XDG_RUNTIME_DIR_ENV] ?? null,
    startedAt,
    updatedAt: new Date().toISOString(),
    port: plan.port,
    pidStartTime: pids.pidStartTime,
    cliStartTime: pids.cliStartTime,
    serverPid: pids.serverPid,
    serverStartTime: pids.serverStartTime,
  };
}

function spawnOrcaCli(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  onSpawn?: (pid: number) => void,
): Promise<number> {
  return new Promise<number>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [CLI_BIN_PATH, ...args], { cwd: process.cwd(), env: { ...env }, stdio: "inherit" });
    if (child.pid !== undefined) onSpawn?.(child.pid);
    let receivedSignal: NodeJS.Signals | null = null;
    let escalateSignal: AbortSignal | null = null;
    const onEscalate = (): void => { child.kill("SIGKILL"); };
    const listeners: ReadonlyArray<readonly [NodeJS.Signals, () => void]> = FORWARD_SIGNALS.map((sig) => {
      const handler = (): void => {
        receivedSignal = sig;
        child.kill(sig === "SIGHUP" ? "SIGTERM" : sig);
        if (escalateSignal === null) {
          escalateSignal = AbortSignal.timeout(TERMINATE_GRACE_MS);
          escalateSignal.addEventListener("abort", onEscalate, { once: true });
        }
      };
      process.on(sig, handler);
      return [sig, handler];
    });
    const detach = (): void => {
      escalateSignal?.removeEventListener("abort", onEscalate);
      for (const [sig, handler] of listeners) process.off(sig, handler);
    };
    child.once("error", (err) => { detach(); rejectPromise(err); });
    child.once("close", (code, signal) => {
      detach();
      if (code !== null) { resolvePromise(receivedSignal === "SIGHUP" && code === 0 ? 129 : code); return; }
      resolvePromise(receivedSignal === "SIGHUP" ? 129 : signal !== null ? 128 : 1);
    });
  });
}

async function buildBoardIntoInstance(plan: RealVerifyPlan): Promise<void> {
  await buildBoardUnlessFresh({
    repoRoot: REPO_ROOT,
    boardDistDir: plan.boardDistDir,
    build: async () => {
      process.stderr.write(`[verify:real] building board front end into ${plan.boardDistDir}\n`);
      await viteBuild({
        root: BOARD_ROOT, cacheDir: join(plan.instanceDir, ".vite-cache"),
        logLevel: "silent", build: { outDir: plan.boardDistDir, emptyOutDir: true },
      });
    },
  });
}

function writeIgnoredHcSessionNotice(plan: RealVerifyPlan): void {
  if (plan.ignoredOuterHcSession !== null) {
    process.stderr.write(`[verify:real] ignoring external ${HC_SESSION_ENV}=${plan.ignoredOuterHcSession}; using instance session ${plan.hcSession}\n`);
  }
}

const PORT_SLEEP_GATE = new Int32Array(new SharedArrayBuffer(4));

async function waitForPortReleased(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (await isPortListening(port)) {
    if (Date.now() >= deadline) return false;
    Atomics.wait(PORT_SLEEP_GATE, 0, 0, PORT_POLL_MS);
  }
  return true;
}

type ForegroundStopOutcome =
  | { readonly ok: true; readonly portToCheck: number | null }
  | { readonly ok: false };

async function stopInstanceForegroundProcesses(plan: RealVerifyPlan): Promise<ForegroundStopOutcome> {
  const status = await readInstanceRecordStatus(plan.instanceDir);
  if (status.kind === "missing") return { ok: true, portToCheck: null };
  if (status.kind === "corrupt") {
    const recPath = instanceRecordPath(plan.instanceDir);
    process.stderr.write(
      `[verify:real] unreadable instance record "${recPath}" for instance ${plan.instanceName} (${status.reason}); keeping instance directory "${plan.instanceDir}". Verify no processes for this instance are running, stop them if needed, delete "${recPath}", and retry --clean\n`,
    );
    return { ok: false };
  }
  const { record } = status;
  if (record.instanceName !== plan.instanceName) return { ok: true, portToCheck: null };
  const effectiveRecord = withDiscoveredServerPid(record);
  const termResult = await stopRecordedInstanceProcesses(effectiveRecord);
  if (!termResult.ok) {
    const summary = termResult.failures
      .map((f) => `${f.role} pid=${String(f.pid)} (${f.reason}: ${f.detail})`)
      .join("; ");
    process.stderr.write(`[verify:real] failed to stop recorded process(es) for instance ${plan.instanceName}: ${summary}; keeping instance directory "${plan.instanceDir}" so you can retry --clean\n`);
    return { ok: false };
  }
  return { ok: true, portToCheck: effectiveRecord.port ?? null };
}

async function runClean(plan: RealVerifyPlan): Promise<number> {
  const preCheck = await assertSafeCleanTarget(plan);
  if (!preCheck.ok) { process.stderr.write(`${preCheck.reason}\n`); return 1; }
  if (plan.ownedRuntimeDir !== null) {
    const rtCheck = await assertSafeOwnedRuntimeDir(plan.ownedRuntimeDir);
    if (!rtCheck.ok) { process.stderr.write(`${rtCheck.reason}\n`); return 1; }
  }
  process.stderr.write(`[verify:real] clean instance=${plan.instanceName} dir=${plan.instanceDir} service=${plan.serviceName} session=${plan.hcSession}\n`);
  writeIgnoredHcSessionNotice(plan);
  const stopOutcome = await stopInstanceForegroundProcesses(plan);
  if (!stopOutcome.ok) return 1;
  const uninstallCode = await spawnOrcaCli(["service", "uninstall"], plan.verifyEnv);
  if (uninstallCode !== 0) return uninstallCode;
  if (stopOutcome.portToCheck !== null && !(await waitForPortReleased(stopOutcome.portToCheck, PORT_RELEASE_TIMEOUT_MS))) {
    process.stderr.write(`[verify:real] port ${String(stopOutcome.portToCheck)} for instance ${plan.instanceName} is still listening; keeping instance directory "${plan.instanceDir}" so you can retry --clean\n`);
    return 1;
  }
  const stopResult = await stopHerdrCoreSession(plan);
  if (stopResult.kind === "skipped") {
    process.stderr.write(`[verify:real] hc binary "${stopResult.hcBin}" not found; skipping herdr-core stop for session ${plan.hcSession}\n`);
  } else if (stopResult.kind === "failed") {
    process.stderr.write(`[verify:real] failed to stop herdr-core session ${plan.hcSession} (${stopResult.reason}); keeping instance directory "${plan.instanceDir}" so you can retry --clean\n`);
    return stopResult.exitCode;
  }
  const postCheck = await assertSafeCleanTarget(plan);
  if (!postCheck.ok) { process.stderr.write(`${postCheck.reason}\n`); return 1; }
  if (postCheck.exists) await rm(plan.instanceDir, { recursive: true, force: true });
  if (plan.ownedRuntimeDir !== null) {
    const rtClean = await cleanSafeOwnedRuntimeDir(plan.ownedRuntimeDir);
    if (!rtClean.ok) { process.stderr.write(`${rtClean.reason}\n`); return 1; }
  }
  return 0;
}

async function runList(plan: RealVerifyPlan): Promise<number> {
  const rootCheck = await resolveSafeVerifyRoot(plan.verifyRoot);
  if (!rootCheck.ok) { process.stderr.write(`${rootCheck.reason}\n`); return 1; }
  for (const entry of await listVerifyInstances(plan.verifyRoot)) {
    process.stdout.write(`${formatListedInstanceLine(entry)}\n`);
  }
  return 0;
}

function startServerPidDiscovery(cliPid: number, onFound: (serverPid: number) => void): () => void {
  let stopped = false;
  let activeSignal: AbortSignal | null = null;
  let attempts = 0;
  const schedule = (): void => {
    if (stopped) return;
    const signal = AbortSignal.timeout(SERVER_DISCOVERY_POLL_MS);
    activeSignal = signal;
    signal.addEventListener("abort", onTick, { once: true });
  };
  const onTick = (): void => {
    activeSignal = null;
    if (stopped) return;
    attempts += 1;
    const serverPid = findDirectChildPid(cliPid);
    if (serverPid !== null) {
      stopped = true;
      onFound(serverPid);
      return;
    }
    if (attempts < SERVER_DISCOVERY_MAX_POLLS) schedule();
  };
  schedule();
  return (): void => {
    stopped = true;
    activeSignal?.removeEventListener("abort", onTick);
    activeSignal = null;
  };
}

async function checkCanTakeOverRecord(plan: RealVerifyPlan): Promise<"takeover" | "delegate" | "refuse"> {
  const status = await readInstanceRecordStatus(plan.instanceDir);
  if (status.kind === "corrupt") {
    const recPath = instanceRecordPath(plan.instanceDir);
    process.stderr.write(`[verify:real] unreadable instance record "${recPath}" for instance ${plan.instanceName} (${status.reason}); refusing to overwrite it\n`);
    return "refuse";
  }
  const existing = status.kind === "ok" ? status.record : null;
  if (existing === null || existing.pid === process.pid) return "takeover";
  const entryState = checkVerifyProcessState(existing.pid, "entry", { startTime: existing.pidStartTime ?? null, instanceName: existing.instanceName });
  if (entryState === "unknown") {
    process.stderr.write(`[verify:real] could not verify existing entry pid=${String(existing.pid)} for instance ${plan.instanceName}; refusing to overwrite instance record "${instanceRecordPath(plan.instanceDir)}"\n`);
    return "refuse";
  }
  return entryState === "match" ? "delegate" : "takeover";
}

async function finishTrackedServe(plan: RealVerifyPlan, lastPids: TrackedPids): Promise<void> {
  const stopResult = await stopHerdrCoreSession(plan);
  if (stopResult.kind === "failed") {
    process.stderr.write(`[verify:real] failed to stop herdr-core session ${plan.hcSession} (${stopResult.reason})\n`);
    return;
  }
  if (stopResult.kind === "skipped") {
    process.stderr.write(`[verify:real] hc binary "${stopResult.hcBin}" not found; skipping herdr-core stop for session ${plan.hcSession}\n`);
  }
  const serverState = lastPids.serverPid !== null
    ? checkVerifyProcessState(lastPids.serverPid, "server", { startTime: lastPids.serverStartTime })
    : "dead";
  if (serverState === "match" || serverState === "unknown") {
    process.stderr.write(`[verify:real] server pid=${String(lastPids.serverPid)} for instance ${plan.instanceName} is still running (${serverState}); keeping instance record "${instanceRecordPath(plan.instanceDir)}" so --clean can stop it\n`);
    return;
  }
  await removeInstanceRecord(plan.instanceDir);
}

async function runTrackedServe(plan: RealVerifyPlan): Promise<number> {
  const takeover = await checkCanTakeOverRecord(plan);
  if (takeover === "refuse") return 1;
  if (takeover === "delegate") return spawnOrcaCli(plan.orcaArgs, plan.verifyEnv);
  const startedAt = new Date().toISOString();
  const pidStartTime = readProcessStartTime(process.pid);
  let lastPids: TrackedPids = { pidStartTime, cliPid: null, cliStartTime: null, serverPid: null, serverStartTime: null };
  const queueWrite = (prev: Promise<void>, pids: TrackedPids): Promise<void> => {
    lastPids = pids;
    return prev.then(() => writeInstanceRecord(plan.instanceDir, buildInstanceRecord(plan, startedAt, pids))).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[verify:real] failed to update instance record: ${msg}\n`);
    });
  };
  await writeInstanceRecord(plan.instanceDir, buildInstanceRecord(plan, startedAt, lastPids));
  let pendingWrite: Promise<void> = Promise.resolve();
  let stopDiscovery: () => void = () => undefined;
  try {
    return await spawnOrcaCli(plan.orcaArgs, plan.verifyEnv, (cliPid) => {
      const cliStartTime = readProcessStartTime(cliPid);
      pendingWrite = queueWrite(pendingWrite, { pidStartTime, cliPid, cliStartTime, serverPid: null, serverStartTime: null });
      stopDiscovery = startServerPidDiscovery(cliPid, (serverPid) => {
        const serverStartTime = readProcessStartTime(serverPid);
        pendingWrite = queueWrite(pendingWrite, { pidStartTime, cliPid, cliStartTime, serverPid, serverStartTime });
      });
    });
  } finally {
    stopDiscovery();
    await pendingWrite;
    await finishTrackedServe(plan, lastPids);
  }
}

async function runRealVerifyCli(
  rawArgv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  const planned = planRealVerifyRun(rawArgv, env);
  if (!planned.ok) { process.stderr.write(`${planned.reason}\n`); return 1; }
  const { plan } = planned;
  if (plan.list) return runList(plan);
  if (plan.clean) return runClean(plan);
  await sweepStaleInstances(plan.verifyRoot, { excludeInstanceName: plan.instanceName, env: plan.verifyEnv });
  if (plan.ownedRuntimeDir !== null) {
    const ensured = await ensureSafeOwnedRuntimeDir(plan.ownedRuntimeDir);
    if (!ensured.ok) { process.stderr.write(`${ensured.reason}\n`); return 1; }
  }
  process.stderr.write(`[verify:real] instance=${plan.instanceName} dir=${plan.instanceDir} port=${String(plan.port)} service=${plan.serviceName} session=${plan.hcSession}\n`);
  writeIgnoredHcSessionNotice(plan);
  if (plan.buildsBoard) await buildBoardIntoInstance(plan);
  return isForegroundServe(plan.orcaArgs) ? runTrackedServe(plan) : spawnOrcaCli(plan.orcaArgs, plan.verifyEnv);
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
}

if (isMainEntry()) {
  runRealVerifyCli()
    .then((code) => { process.exitCode = code; })
    .catch((err: unknown) => {
      process.stderr.write(`[verify:real] failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
