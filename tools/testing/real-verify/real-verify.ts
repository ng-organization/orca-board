import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { lstat, readlink, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { HC_SESSION_ENV } from "@orca-board/host-runtime";
import { build as viteBuild } from "vite";
import {
  assertSafeOwnedRuntimeDir,
  cleanSafeOwnedRuntimeDir,
  ensureSafeOwnedRuntimeDir,
  stopHerdrCoreSession,
} from "./real-verify-hc.ts";
import { buildBoardUnlessFresh } from "./real-verify-board-build.ts";
import {
  VERIFY_CACHE_SUBDIR,
  planRealVerifyRun,
  type RealVerifyPlan,
} from "./real-verify-plan.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const BOARD_ROOT = resolve(REPO_ROOT, "apps", "board");
const CLI_BIN_PATH = resolve(REPO_ROOT, "apps", "cli", "src", "bin.ts");
const FORWARD_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];

function isErrorCode(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && err.code === code;
}

type CleanTargetCheck =
  | { readonly ok: true; readonly exists: boolean }
  | { readonly ok: false; readonly reason: string };

async function readSymlinkTarget(linkPath: string): Promise<string> {
  try {
    return await readlink(linkPath);
  } catch (err: unknown) {
    if (err instanceof Error) {
      return "<unreadable>";
    }
    throw err;
  }
}

async function resolveSafeVerifyRoot(
  verifyRoot: string,
): Promise<
  | { readonly ok: true; readonly realRoot: string | null }
  | { readonly ok: false; readonly reason: string }
> {
  try {
    const rootStat = await lstat(verifyRoot);
    if (rootStat.isSymbolicLink()) {
      const target = await readSymlinkTarget(verifyRoot);
      return {
        ok: false,
        reason: `Refused --clean: "${verifyRoot}" (${VERIFY_CACHE_SUBDIR}) is a symbolic link (symlink -> "${target}").`,
      };
    }
    return { ok: true, realRoot: await realpath(verifyRoot) };
  } catch (err: unknown) {
    if (isErrorCode(err, "ENOENT")) {
      return { ok: true, realRoot: null };
    }
    throw err;
  }
}

async function assertSafeCleanTarget(
  plan: Pick<RealVerifyPlan, "verifyRoot" | "instanceDir" | "instanceName">,
): Promise<CleanTargetCheck> {
  if (
    dirname(plan.instanceDir) !== plan.verifyRoot ||
    !plan.instanceDir.startsWith(`${plan.verifyRoot}${sep}`)
  ) {
    return {
      ok: false,
      reason: `Refused --clean for --instance "${plan.instanceName}": target is outside ${VERIFY_CACHE_SUBDIR}.`,
    };
  }
  const rootCheck = await resolveSafeVerifyRoot(plan.verifyRoot);
  if (!rootCheck.ok) return rootCheck;
  if (rootCheck.realRoot === null) {
    return { ok: true, exists: false };
  }
  let dirStat;
  try {
    dirStat = await lstat(plan.instanceDir);
  } catch (err: unknown) {
    if (isErrorCode(err, "ENOENT")) {
      return { ok: true, exists: false };
    }
    throw err;
  }
  if (dirStat.isSymbolicLink()) {
    const target = await readSymlinkTarget(plan.instanceDir);
    return {
      ok: false,
      reason: `Refused --clean for --instance "${plan.instanceName}": "${plan.instanceDir}" is a symbolic link (symlink -> "${target}") outside ${VERIFY_CACHE_SUBDIR}.`,
    };
  }
  const realTarget = await realpath(plan.instanceDir);
  if (
    dirname(realTarget) !== rootCheck.realRoot ||
    !realTarget.startsWith(`${rootCheck.realRoot}${sep}`)
  ) {
    return {
      ok: false,
      reason: `Refused --clean for --instance "${plan.instanceName}": resolved path "${realTarget}" is outside ${VERIFY_CACHE_SUBDIR}.`,
    };
  }
  return { ok: true, exists: true };
}

function spawnOrcaCli(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<number> {
  return new Promise<number>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [CLI_BIN_PATH, ...args], {
      cwd: process.cwd(),
      env: { ...env },
      stdio: "inherit",
    });
    const listeners: ReadonlyArray<readonly [NodeJS.Signals, () => void]> =
      FORWARD_SIGNALS.map((sig) => {
        const handler = (): void => {
          child.kill(sig);
        };
        process.on(sig, handler);
        return [sig, handler];
      });
    const detach = (): void => {
      for (const [sig, handler] of listeners) {
        process.off(sig, handler);
      }
    };
    child.once("error", (err) => {
      detach();
      rejectPromise(err);
    });
    child.once("close", (code, signal) => {
      detach();
      resolvePromise(code ?? (signal !== null ? 128 : 1));
    });
  });
}

/**
 * Builds the board front end into the instance directory (never the work tree's `apps/board/dist`),
 * with Vite's cache there too, so `--clean` removes everything this run wrote.
 */
async function buildBoardIntoInstance(plan: RealVerifyPlan): Promise<void> {
  await buildBoardUnlessFresh({
    repoRoot: REPO_ROOT,
    boardDistDir: plan.boardDistDir,
    build: async () => {
      process.stderr.write(`[verify:real] building board front end into ${plan.boardDistDir}\n`);
      await viteBuild({
        root: BOARD_ROOT,
        cacheDir: join(plan.instanceDir, ".vite-cache"),
        logLevel: "silent",
        build: { outDir: plan.boardDistDir, emptyOutDir: true },
      });
    },
  });
}

function writeIgnoredHcSessionNotice(plan: RealVerifyPlan): void {
  if (plan.ignoredOuterHcSession !== null) {
    process.stderr.write(
      `[verify:real] ignoring external ${HC_SESSION_ENV}=${plan.ignoredOuterHcSession}; using instance session ${plan.hcSession}\n`,
    );
  }
}

async function runClean(plan: RealVerifyPlan): Promise<number> {
  const preCheck = await assertSafeCleanTarget(plan);
  if (!preCheck.ok) {
    process.stderr.write(`${preCheck.reason}\n`);
    return 1;
  }
  if (plan.ownedRuntimeDir !== null) {
    const rtCheck = await assertSafeOwnedRuntimeDir(plan.ownedRuntimeDir);
    if (!rtCheck.ok) {
      process.stderr.write(`${rtCheck.reason}\n`);
      return 1;
    }
  }
  process.stderr.write(
    `[verify:real] clean instance=${plan.instanceName} dir=${plan.instanceDir} service=${plan.serviceName} session=${plan.hcSession}\n`,
  );
  writeIgnoredHcSessionNotice(plan);
  const uninstallCode = await spawnOrcaCli(["service", "uninstall"], plan.verifyEnv);
  if (uninstallCode !== 0) {
    return uninstallCode;
  }
  const stopResult = await stopHerdrCoreSession(plan);
  if (stopResult.kind === "skipped") {
    process.stderr.write(
      `[verify:real] hc binary "${stopResult.hcBin}" not found; skipping herdr-core stop for session ${plan.hcSession}\n`,
    );
  } else if (stopResult.kind === "failed") {
    process.stderr.write(
      `[verify:real] failed to stop herdr-core session ${plan.hcSession} (${stopResult.reason}); keeping instance directory "${plan.instanceDir}" so you can retry --clean\n`,
    );
    return stopResult.exitCode;
  }
  const postCheck = await assertSafeCleanTarget(plan);
  if (!postCheck.ok) {
    process.stderr.write(`${postCheck.reason}\n`);
    return 1;
  }
  if (postCheck.exists) {
    await rm(plan.instanceDir, { recursive: true, force: true });
  }
  if (plan.ownedRuntimeDir !== null) {
    const rtClean = await cleanSafeOwnedRuntimeDir(plan.ownedRuntimeDir);
    if (!rtClean.ok) {
      process.stderr.write(`${rtClean.reason}\n`);
      return 1;
    }
  }
  return 0;
}

async function runRealVerifyCli(
  rawArgv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  const planned = planRealVerifyRun(rawArgv, env);
  if (!planned.ok) {
    process.stderr.write(`${planned.reason}\n`);
    return 1;
  }
  const { plan } = planned;
  if (plan.clean) {
    return runClean(plan);
  }
  if (plan.ownedRuntimeDir !== null) {
    const ensured = await ensureSafeOwnedRuntimeDir(plan.ownedRuntimeDir);
    if (!ensured.ok) {
      process.stderr.write(`${ensured.reason}\n`);
      return 1;
    }
  }
  process.stderr.write(
    `[verify:real] instance=${plan.instanceName} dir=${plan.instanceDir} port=${String(plan.port)} service=${plan.serviceName} session=${plan.hcSession}\n`,
  );
  writeIgnoredHcSessionNotice(plan);
  if (plan.buildsBoard) {
    await buildBoardIntoInstance(plan);
  }
  return spawnOrcaCli(plan.orcaArgs, plan.verifyEnv);
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const selfPath = fileURLToPath(import.meta.url);
  return realpathSync(resolve(entry)) === realpathSync(selfPath);
}

if (isMainEntry()) {
  runRealVerifyCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[verify:real] failed: ${msg}\n`);
      process.exitCode = 1;
    });
}
