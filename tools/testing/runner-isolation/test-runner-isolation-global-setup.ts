import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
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

export default async function setupTestRunnerIsolation(project: TestProject): Promise<void> {
  if (Reflect.get(globalThis, ACTIVE_ISOLATION_KEY) === true) {
    return;
  }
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
    await cleanupShortSocketDir(shortSocketDir);
    await cleanupRunRootDir(runRoot);
    throw err;
  }
  Reflect.set(globalThis, ACTIVE_ISOLATION_KEY, true);
  project.vitest.onClose(async () => {
    let deferredError: Error | null = null;
    try {
      assertNoPersistedUnitPortViolations(runRoot);
    } catch (err: unknown) {
      deferredError = err instanceof Error
        ? err
        : new Error("Unit port guard check failed.", { cause: err });
    } finally {
      Reflect.set(globalThis, ACTIVE_ISOLATION_KEY, false);
      await cleanupShortSocketDir(shortSocketDir);
      await cleanupRunRootDir(runRoot);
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
  });
}
