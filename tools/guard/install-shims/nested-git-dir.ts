import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isEnoentError } from "../../quality/check-shared.ts";
import { captureCommand } from "../scan/types.ts";
import { assertSafePathValue, shellSingleQuote } from "./shim-installer-render.ts";

const REPLACED_NAMES: ReadonlySet<string> = new Set([
  "git",
  "git-push",
  "git-send-pack",
  "git-http-push",
]);

const TEMPLATE_PATH = resolve(import.meta.dirname, "..", "..", "git-nested-shim.sh");

function escapeSingleQuotedList(lines: readonly string[]): string {
  return lines.join("\n").replaceAll("'", "'\\''");
}

function envWithoutGitExecPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env };
  delete cleaned["GIT_EXEC_PATH"];
  return cleaned;
}

function renderNestedShimScript(params: {
  readonly template: string;
  readonly realGit: string;
  readonly realExecPath: string;
  readonly nestedDir: string;
  readonly shim: string;
  readonly builtins: readonly string[];
  readonly execNames: readonly string[];
}): string {
  return params.template
    .replaceAll("@REAL_GIT@", () => shellSingleQuote(params.realGit))
    .replaceAll("@REAL_EXEC_PATH@", () => shellSingleQuote(params.realExecPath))
    .replaceAll("@NESTED_DIR@", () => shellSingleQuote(params.nestedDir))
    .replaceAll("@SHIM@", () => shellSingleQuote(params.shim))
    .replaceAll("@BUILTINS@", () => escapeSingleQuotedList(params.builtins))
    .replaceAll("@EXEC_NAMES@", () => escapeSingleQuotedList(params.execNames));
}

async function queryRealGitInfo(
  realGit: string,
  cwd: string,
): Promise<{
  readonly realExecPath: string;
  readonly builtins: readonly string[];
  readonly execNames: readonly string[];
}> {
  const cleanEnv = envWithoutGitExecPath(process.env);
  const execPathRes = await captureCommand(realGit, ["--exec-path"], cwd, cleanEnv);
  if (execPathRes.exitCode !== 0) {
    throw new Error(
      `查询真 git 程序目录失败（退出码 ${String(execPathRes.exitCode)}）：${execPathRes.stderr.trim()}`,
    );
  }
  const realExecPath = execPathRes.stdout.trim();
  if (realExecPath.length === 0) {
    throw new Error("查询真 git 程序目录返回空值");
  }

  const builtinsRes = await captureCommand(realGit, ["--list-cmds=builtins"], cwd, cleanEnv);
  if (builtinsRes.exitCode !== 0) {
    throw new Error(
      `查询真 git 自带命令列表失败（退出码 ${String(builtinsRes.exitCode)}）：${builtinsRes.stderr.trim()}`,
    );
  }
  const builtins = builtinsRes.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((name) => name.length > 0);
  const execNames = (await readdir(realExecPath)).sort();
  return { realExecPath, builtins, execNames };
}

async function targetExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch (err: unknown) {
    if (isEnoentError(err)) return false;
    throw err;
  }
}

async function populateStagingDir(params: {
  readonly stagingDir: string;
  readonly realExecPath: string;
  readonly execNames: readonly string[];
  readonly scriptContent: string;
}): Promise<void> {
  for (const name of params.execNames) {
    const destPath = join(params.stagingDir, name);
    if (REPLACED_NAMES.has(name)) {
      await writeFile(destPath, params.scriptContent, { encoding: "utf8", mode: 0o755 });
      await chmod(destPath, 0o755);
    } else {
      await symlink(join(params.realExecPath, name), destPath);
    }
  }
}

async function swapDirectoryAtomically(
  stagingDir: string,
  targetDir: string,
  parentDir: string,
): Promise<void> {
  if (!(await targetExists(targetDir))) {
    await rename(stagingDir, targetDir);
    return;
  }
  const suffix = `${String(process.pid)}-${randomBytes(4).toString("hex")}`;
  const backupDir = join(parentDir, `.${basename(targetDir)}.old-${suffix}`);
  await rename(targetDir, backupDir);
  try {
    await rename(stagingDir, targetDir);
  } catch (err: unknown) {
    await rename(backupDir, targetDir);
    throw err;
  }
  await rm(backupDir, { recursive: true, force: true });
}

export async function buildNestedGitDir(params: {
  realGit: string;
  shim: string;
  targetDir: string;
}): Promise<void> {
  assertSafePathValue(params.realGit, "真 git 路径");
  assertSafePathValue(params.shim, "shim 路径");
  assertSafePathValue(params.targetDir, "里层 git 目录");

  const parentDir = dirname(params.targetDir);
  await mkdir(parentDir, { recursive: true });
  const { realExecPath, builtins, execNames } = await queryRealGitInfo(params.realGit, parentDir);
  const template = await readFile(TEMPLATE_PATH, "utf8");
  const scriptContent = renderNestedShimScript({
    template,
    realGit: params.realGit,
    realExecPath,
    nestedDir: params.targetDir,
    shim: params.shim,
    builtins,
    execNames,
  });

  const suffix = `${String(process.pid)}-${randomBytes(4).toString("hex")}`;
  const stagingDir = join(parentDir, `.${basename(params.targetDir)}.staging-${suffix}`);
  await mkdir(stagingDir, { recursive: true });
  try {
    await populateStagingDir({ stagingDir, realExecPath, execNames, scriptContent });
    await swapDirectoryAtomically(stagingDir, params.targetDir, parentDir);
  } catch (err: unknown) {
    await rm(stagingDir, { recursive: true, force: true });
    throw err;
  }
}
