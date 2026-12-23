import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  HOME_ENV,
  XDG_RUNTIME_DIR_ENV,
  applyIsolatedTestEnvToProcess,
  type IsolatedTestEnvDirs,
} from "@orca-board/host-runtime";
import {
  NODE_COMPILE_CACHE_ENV,
  ORCA_SHORT_SOCKET_DIR_ENV,
} from "../temp-cleanup/temp-cleanup-config.ts";
import { forceRemoveDirSync } from "../temp-cleanup/temp-cleanup-fs.ts";
import { stopHerdrCoreSessionsInRootSync } from "../temp-cleanup/temp-cleanup-herdr.ts";
import { assertTempLedgerJoined } from "../temp-cleanup/temp-ledger.ts";
import { pinTestRunnerCaches } from "./test-runner-isolation-cache.ts";
import { DOC_READS_DIR_NAME, installDocsGuard, registerDocsGuardHooks } from "./test-runner-isolation-docs-guard.ts";
import {
  UNIT_PORT_VIOLATIONS_DIR_NAME,
  installOwnerPortGuard,
  registerUnitPortGuardHooks,
  setUnitPortViolationsDir,
} from "./test-runner-isolation-port-guard.ts";
import { installSubprocessIsolationGuard } from "./test-runner-isolation-subprocess-guard.ts";

const RUN_ROOT_PREFIX = "orca-test-run-";
const FILE_ROOT_PREFIX = "orca-test-file-";
const TMPDIR_ENV = "TMPDIR";
const TMP_ENV = "TMP";
const TEMP_ENV = "TEMP";
const CURRENT_ROOT_KEY = Symbol.for("orca-board.test-runner-isolation.current-file-root");
const RUN_FILES_BASE_KEY = Symbol.for("orca-board.test-runner-isolation.run-files-base");
const EXIT_HOOK_KEY = Symbol.for("orca-board.test-runner-isolation.exit-cleanup-registered");
const REAL_RUNTIME_DIRS_KEY = Symbol.for("orca-board.test-runner-isolation.real-runtime-dirs");

function safeRemoveFileRoot(root: unknown): void {
  if (
    typeof root !== "string" ||
    !isAbsolute(root) ||
    !basename(root).startsWith(FILE_ROOT_PREFIX)
  ) {
    return;
  }
  try {
    try {
      stopHerdrCoreSessionsInRootSync(root, { env: process.env });
    } catch (stopErr: unknown) {
      process.stderr.write(
        `Warning: failed to stop isolated herdr-core sessions under ${root}: ${stopErr instanceof Error ? stopErr.message : String(stopErr)}\n`,
      );
    }
    forceRemoveDirSync(root);
  } catch (err: unknown) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
      throw err;
    }
  }
}

function ensureFileIsolationDirs(dirs: IsolatedTestEnvDirs): void {
  const dirList = [
    dirs.homeDir,
    dirs.xdgConfigHome,
    dirs.xdgDataHome,
    dirs.xdgStateHome,
    dirs.xdgCacheHome,
    dirs.xdgRuntimeDir,
    dirs.tmpDir,
  ];
  for (const dir of dirList) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function resolveRunFilesBaseDirOnce(): string {
  const cached: unknown = Reflect.get(globalThis, RUN_FILES_BASE_KEY);
  if (typeof cached === "string" && cached.length > 0 && existsSync(cached)) {
    return cached;
  }
  const envHome = process.env[HOME_ENV]?.trim();
  if (envHome !== undefined && isAbsolute(envHome)) {
    const parent = dirname(envHome);
    const runFilesDir = join(parent, "files");
    if (basename(parent).startsWith(RUN_ROOT_PREFIX) && existsSync(runFilesDir)) {
      Reflect.set(globalThis, RUN_FILES_BASE_KEY, runFilesDir);
      return runFilesDir;
    }
  }
  return tmpdir();
}

function collectRealRuntimeDirsOnce(): readonly string[] {
  const existing: unknown = Reflect.get(globalThis, REAL_RUNTIME_DIRS_KEY);
  if (Array.isArray(existing)) {
    return existing.filter((item): item is string => typeof item === "string");
  }
  const initial: string[] = [];
  const raw = process.env[XDG_RUNTIME_DIR_ENV]?.trim();
  if (
    raw !== undefined &&
    raw.length > 0 &&
    isAbsolute(raw) &&
    !raw.includes(FILE_ROOT_PREFIX) &&
    !raw.includes(RUN_ROOT_PREFIX)
  ) {
    initial.push(raw);
  }
  Reflect.set(globalThis, REAL_RUNTIME_DIRS_KEY, initial);
  return initial;
}

function registerExitCleanupOnce(): void {
  if (Reflect.get(globalThis, EXIT_HOOK_KEY) === true) {
    return;
  }
  process.once("exit", () => {
    safeRemoveFileRoot(Reflect.get(globalThis, CURRENT_ROOT_KEY));
    Reflect.set(globalThis, CURRENT_ROOT_KEY, null);
  });
  Reflect.set(globalThis, EXIT_HOOK_KEY, true);
}

function setupFileIsolation(): void {
  const realRuntimeDirs = collectRealRuntimeDirsOnce();
  const baseDir = resolveRunFilesBaseDirOnce();
  pinTestRunnerCaches(process.env, { useSystemHome: true });

  const previousRoot: unknown = Reflect.get(globalThis, CURRENT_ROOT_KEY);
  safeRemoveFileRoot(previousRoot);

  const fileRoot = mkdtempSync(join(baseDir, FILE_ROOT_PREFIX));
  Reflect.set(globalThis, CURRENT_ROOT_KEY, fileRoot);
  registerExitCleanupOnce();

  const { dirs, markerValue } = applyIsolatedTestEnvToProcess(fileRoot, process.env);
  ensureFileIsolationDirs(dirs);

  const runParent = dirname(baseDir);
  const isInRunRoot =
    basename(baseDir) === "files" && basename(runParent).startsWith(RUN_ROOT_PREFIX);
  const effectiveTmpDir = isInRunRoot ? join(runParent, "tmp") : dirs.tmpDir;
  if (isInRunRoot) {
    assertTempLedgerJoined(runParent);
    mkdirSync(effectiveTmpDir, { recursive: true, mode: 0o700 });
    process.env[TMPDIR_ENV] = effectiveTmpDir;
    process.env[TMP_ENV] = effectiveTmpDir;
    process.env[TEMP_ENV] = effectiveTmpDir;
  }
  setUnitPortViolationsDir(
    isInRunRoot
      ? join(runParent, UNIT_PORT_VIOLATIONS_DIR_NAME)
      : null,
  );
  installOwnerPortGuard();
  installDocsGuard(join(isInRunRoot ? runParent : fileRoot, DOC_READS_DIR_NAME));
  const shortSocketDir = process.env[ORCA_SHORT_SOCKET_DIR_ENV];
  const nodeCompileCacheDir = process.env[NODE_COMPILE_CACHE_ENV];
  installSubprocessIsolationGuard({
    markerValue,
    fallbackRuntimeDir: dirs.xdgRuntimeDir,
    dbusSessionBusAddress: dirs.dbusSessionBusAddress,
    fallbackTmpDir: effectiveTmpDir,
    ...(shortSocketDir !== undefined ? { shortSocketDir } : {}),
    ...(nodeCompileCacheDir !== undefined ? { nodeCompileCacheDir } : {}),
    realRuntimeDirs,
  });
}

setupFileIsolation();
await registerUnitPortGuardHooks();
await registerDocsGuardHooks();
