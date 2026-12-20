import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type { TestProject } from "vitest/node";
import {
  ORCA_ISOLATED_RUN_ENV,
  applyIsolatedTestEnvToProcess,
  findOwnerCopyCollisions,
  isIsolatedRun,
  resolveRuntimePaths,
  type IsolatedTestEnvDirs,
} from "@orca-board/host-runtime";
import { pinTestRunnerCaches } from "./test-runner-isolation-cache.ts";
import {
  UNIT_PORT_VIOLATIONS_DIR_NAME,
  assertNoPersistedUnitPortViolations,
} from "./test-runner-isolation-port-guard.ts";

const RUN_ROOT_PREFIX = "orca-test-run-";
const SYSTEMCTL_PROBE_TIMEOUT_MS = 5_000;

async function ensureIsolationDirs(dirs: IsolatedTestEnvDirs): Promise<void> {
  const dirList = [
    dirs.homeDir,
    dirs.xdgConfigHome,
    dirs.xdgDataHome,
    dirs.xdgStateHome,
    dirs.xdgCacheHome,
    dirs.xdgRuntimeDir,
    join(dirs.rootDir, "files"),
    join(dirs.rootDir, UNIT_PORT_VIOLATIONS_DIR_NAME),
  ];
  for (const dir of dirList) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
}

async function cleanupRunRoot(runRoot: string): Promise<void> {
  if (!isAbsolute(runRoot) || !basename(runRoot).startsWith(RUN_ROOT_PREFIX)) {
    return;
  }
  await rm(runRoot, { recursive: true, force: true });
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
  pinTestRunnerCaches(process.env, { useSystemHome: false });
  const runRoot = await mkdtemp(join(tmpdir(), RUN_ROOT_PREFIX));
  try {
    const { dirs } = applyIsolatedTestEnvToProcess(runRoot, process.env);
    await ensureIsolationDirs(dirs);
    assertMarkerActive();
    assertDefaultDirsNotOwnerCopy();
    assertServiceManagerUnreachable();
  } catch (err: unknown) {
    await cleanupRunRoot(runRoot);
    throw err;
  }
  project.vitest.onClose(async () => {
    try {
      assertNoPersistedUnitPortViolations(runRoot);
    } finally {
      await cleanupRunRoot(runRoot);
    }
  });
}
