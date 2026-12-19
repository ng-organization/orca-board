import { existsSync, statSync } from "node:fs";
import { chmod, lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as viteBuild } from "vite";

const PREBUILT_BOARD_DIST_ENV = "ORCA_TEST_PREBUILT_BOARD_DIST";
const PREBUILT_BOARD_DIR_PREFIX = "orca-board-prebuilt-";
const BOARD_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "apps",
  "board",
);

function isMissingEntryError(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

async function makeTreeReadOnly(target: string): Promise<void> {
  const info = await lstat(target);
  if (info.isSymbolicLink()) {
    return;
  }
  if (info.isDirectory()) {
    const entries = await readdir(target);
    for (const entry of entries) {
      await makeTreeReadOnly(join(target, entry));
    }
    await chmod(target, 0o555);
    return;
  }
  if (info.isFile()) {
    await chmod(target, 0o444);
  }
}

async function makeTreeWritable(target: string): Promise<void> {
  let info;
  try {
    info = await lstat(target);
  } catch (err: unknown) {
    if (isMissingEntryError(err)) {
      return;
    }
    throw err;
  }
  if (info.isSymbolicLink()) {
    return;
  }
  if (info.isDirectory()) {
    await chmod(target, 0o700);
    const entries = await readdir(target);
    for (const entry of entries) {
      await makeTreeWritable(join(target, entry));
    }
    return;
  }
  if (info.isFile()) {
    await chmod(target, 0o600);
  }
}

async function cleanupPrebuiltDir(distDir: string): Promise<void> {
  if (!isAbsolute(distDir) || !basename(distDir).startsWith(PREBUILT_BOARD_DIR_PREFIX)) {
    return;
  }
  await makeTreeWritable(distDir);
  await rm(distDir, { recursive: true, force: true });
}

function restoreEnvVar(previousValue: string | undefined): void {
  if (previousValue === undefined) {
    Reflect.deleteProperty(process.env, PREBUILT_BOARD_DIST_ENV);
  } else {
    process.env[PREBUILT_BOARD_DIST_ENV] = previousValue;
  }
}

function hasValidPrebuiltDir(distDir: string): boolean {
  try {
    return statSync(distDir).isDirectory() && statSync(join(distDir, "index.html")).isFile();
  } catch (err: unknown) {
    if (isMissingEntryError(err)) {
      return false;
    }
    throw err;
  }
}

export default async function setupPrebuiltBoard(): Promise<() => Promise<void>> {
  const previousValue = process.env[PREBUILT_BOARD_DIST_ENV];
  const inherited = previousValue?.trim();
  if (inherited !== undefined && inherited.length > 0) {
    if (!hasValidPrebuiltDir(inherited)) {
      throw new Error(
        `Inherited ${PREBUILT_BOARD_DIST_ENV} is invalid or missing index.html: ${inherited}`,
      );
    }
    return (): Promise<void> => Promise.resolve();
  }
  const distDir = await mkdtemp(join(tmpdir(), PREBUILT_BOARD_DIR_PREFIX));
  try {
    await viteBuild({
      root: BOARD_DIR,
      logLevel: "silent",
      build: {
        outDir: distDir,
        emptyOutDir: true,
      },
    });
    const indexPath = join(distDir, "index.html");
    if (!existsSync(indexPath)) {
      throw new Error(`Prebuilt board build did not emit index.html in ${distDir}`);
    }
    await makeTreeReadOnly(distDir);
    process.env[PREBUILT_BOARD_DIST_ENV] = distDir;
  } catch (err: unknown) {
    restoreEnvVar(previousValue);
    await cleanupPrebuiltDir(distDir);
    throw err;
  }
  return async () => {
    restoreEnvVar(previousValue);
    await cleanupPrebuiltDir(distDir);
  };
}
