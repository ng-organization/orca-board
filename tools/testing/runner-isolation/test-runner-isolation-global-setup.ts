import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  ORCA_ISOLATED_RUN_ENV,
  applyIsolatedTestEnvToProcess,
  findOwnerCopyCollisions,
  isIsolatedRun,
  resolveRuntimePaths,
  type IsolatedTestEnvDirs,
} from "@orca-board/host-runtime";
import {
  NODE_COMPILE_CACHE_ENV,
  ORCA_SHORT_SOCKET_DIR_ENV,
  resolveInitialSystemTmpDir,
  resolveTempCleanupConfig,
} from "../temp-cleanup/temp-cleanup-config.ts";
import { pruneCompileCacheDir } from "../temp-cleanup/temp-cleanup-fs.ts";
import { stopHerdrCoreSessionsInRootSync } from "../temp-cleanup/temp-cleanup-herdr.ts";
import {
  checkNoNewOrcaEntries,
  cleanupRunRootDir,
  cleanupShortSocketDir,
  createRunRootDir,
  createShortSocketDir,
  takeOrcaEntriesSnapshot,
  writeRunMeta,
} from "../temp-cleanup/temp-cleanup-run.ts";
import { sweepStaleTestRuns } from "../temp-cleanup/temp-cleanup-sweep.ts";
import { pinTestRunnerCaches } from "./test-runner-isolation-cache.ts";
import {
  UNIT_PORT_VIOLATIONS_DIR_NAME,
  assertNoPersistedUnitPortViolations,
} from "./test-runner-isolation-port-guard.ts";

const SYSTEMCTL_PROBE_TIMEOUT_MS = 5_000;
const ACTIVE_ISOLATION_KEY = Symbol.for("orca-board.test-runner-isolation.active-run");

async function ensureIsolationDirs(dirs: IsolatedTestEnvDirs): Promise<void> {
  const dirList = [
    dirs.homeDir,
    dirs.xdgConfigHome,
    dirs.xdgDataHome,
    dirs.xdgStateHome,
    dirs.xdgCacheHome,
    dirs.xdgRuntimeDir,
    dirs.tmpDir,
    join(dirs.rootDir, "files"),
    join(dirs.rootDir, UNIT_PORT_VIOLATIONS_DIR_NAME),
  ];
  for (const dir of dirList) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
}

function assertMarkerActive(): void {
  if (!isIsolatedRun()) {
    throw new Error(
      `Test runner isolation preflight failed: ${ORCA_ISOLATED_RUN_ENV} is not set.`,
    );
  }
}

function assertDefaultDirsNotOwnerCopy(): void {
  const paths = resolveRuntimePaths({ env: process.env });
  const collisions = findOwnerCopyCollisions({
    dirs: [paths.configDir, paths.dataDir, paths.stateDir, paths.logDir],
    files: [paths.configFile, paths.credentialsFile],
  });
  if (collisions.length > 0) {
    const details = collisions.map((item) => item.message).join("; ");
    throw new Error(
      `Test runner isolation preflight failed: default runtime paths collide with the owner's copy (${details}).`,
    );
  }
}

function assertServiceManagerUnreachable(): void {
  const probe = spawnSync("systemctl", ["--user", "show-environment"], {
    encoding: "utf8",
    timeout: SYSTEMCTL_PROBE_TIMEOUT_MS,
  });
  if (probe.status === 0) {
    throw new Error(
      "Test runner isolation preflight failed: systemctl --user is reachable (connected to the user service manager / 服务管理器).",
    );
  }
}

/**
 * Stops isolated herdr-core sessions, then removes the dirs. Each stop is isolated
 * (`try ... finally`) so a failing stop can never skip a later stop or any dir removal.
 */
async function stopSessionsThenCleanup(runRoot: string, shortSocketDir: string | null): Promise<void> {
  stopSessionsBestEffort(shortSocketDir);
  stopSessionsBestEffort(runRoot);
  try {
    await cleanupShortSocketDir(shortSocketDir);
  } finally {
    await cleanupRunRootDir(runRoot);
  }
}

/**
 * Best-effort stop: any throw is reported on stderr and never rethrown, so it can
 * never replace `deferredError`, skip the leak check, or mask an init error.
 */
function stopSessionsBestEffort(root: string | null): void {
  try {
    stopHerdrCoreSessionsInRootSync(root, { env: process.env });
  } catch (err: unknown) {
    process.stderr.write(
      `Warning: failed to stop isolated herdr-core sessions under ${String(root)}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
}

function createIsolationCloseHandler(
  runRoot: string,
  shortSocketDir: string | null,
  snapshot: Awaited<ReturnType<typeof takeOrcaEntriesSnapshot>>,
  isOwner: () => boolean,
): () => Promise<void> {
  return async () => {
    let deferredError: Error | null = null;
    try {
      assertNoPersistedUnitPortViolations(runRoot);
    } catch (err: unknown) {
      deferredError = err instanceof Error
        ? err
        : new Error("Unit port guard check failed.", { cause: err });
    } finally {
      if (isOwner()) {
        Reflect.deleteProperty(globalThis, ACTIVE_ISOLATION_KEY);
      }
      await stopSessionsThenCleanup(runRoot, shortSocketDir);
    }
    const leakMessage = await checkNoNewOrcaEntries(snapshot);
    if (deferredError !== null) {
      if (leakMessage !== null) {
        process.stderr.write(`${leakMessage}\n`);
      }
      throw deferredError;
    }
    if (leakMessage !== null) {
      throw new Error(leakMessage);
    }
  };
}

export interface TestRunnerIsolationProjectLike {
  readonly vitest: {
    readonly onClose: (fn: () => Promise<void>) => void;
  };
}

async function initializeTestRunnerIsolation(
  project: TestRunnerIsolationProjectLike,
  ownerPromise: () => Promise<void> | null,
): Promise<void> {
  const cleanupConfig = resolveTempCleanupConfig(process.env);
  const systemTmpDir = resolveInitialSystemTmpDir();
  pinTestRunnerCaches(process.env, { useSystemHome: false });

  await sweepStaleTestRuns(systemTmpDir, cleanupConfig.shortSocketBaseDir, cleanupConfig.staleMs);
  await pruneCompileCacheDir(cleanupConfig.compileCacheDir, cleanupConfig.compileCacheMaxBytes);
  const snapshot = await takeOrcaEntriesSnapshot(systemTmpDir, cleanupConfig.shortSocketBaseDir);

  const runRoot = await createRunRootDir(systemTmpDir, process.pid);
  let shortSocketDir: string | null = null;
  try {
    shortSocketDir = await createShortSocketDir(cleanupConfig.shortSocketBaseDir, process.pid);
    await writeRunMeta(runRoot, shortSocketDir, process.pid);
    process.env[ORCA_SHORT_SOCKET_DIR_ENV] = shortSocketDir;
    process.env[NODE_COMPILE_CACHE_ENV] = cleanupConfig.compileCacheDir;
    const { dirs } = applyIsolatedTestEnvToProcess(runRoot, process.env);
    await ensureIsolationDirs(dirs);
    assertMarkerActive();
    assertDefaultDirsNotOwnerCopy();
    assertServiceManagerUnreachable();
  } catch (err: unknown) {
    await stopSessionsThenCleanup(runRoot, shortSocketDir);
    throw err;
  }
  project.vitest.onClose(
    createIsolationCloseHandler(
      runRoot,
      shortSocketDir,
      snapshot,
      () => Reflect.get(globalThis, ACTIVE_ISOLATION_KEY) === ownerPromise(),
    ),
  );
}

export default function setupTestRunnerIsolation(
  project: TestRunnerIsolationProjectLike,
): Promise<void> {
  const existing: unknown = Reflect.get(globalThis, ACTIVE_ISOLATION_KEY);
  if (existing instanceof Promise) {
    return existing.then(() => undefined);
  }
  const ownerRef: { pending: Promise<void> | null } = { pending: null };
  const pending = initializeTestRunnerIsolation(project, () => ownerRef.pending).catch(
    (err: unknown) => {
      if (Reflect.get(globalThis, ACTIVE_ISOLATION_KEY) === pending) {
        Reflect.deleteProperty(globalThis, ACTIVE_ISOLATION_KEY);
      }
      throw err;
    },
  );
  ownerRef.pending = pending;
  Reflect.set(globalThis, ACTIVE_ISOLATION_KEY, pending);
  return pending;
}
