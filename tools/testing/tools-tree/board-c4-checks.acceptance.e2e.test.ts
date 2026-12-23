// #657 验收预写（e2e：复制仓库、跑 package.json `check` 的真实组成命令）。
// 标准 3：apps/board/src/ 下的 .css 只准白名单 5 份（styles.css、shared/tokens.css、agents/shell/shell-drawer.css、
// shared/markdown/safe-markdown.css、terminals/screen/terminal-screen.css），新加一份必须被 `pnpm run check` 拦下。
// 测试假定的约定，只认外面看得到的行为：
// 1. 防回潮检查是 package.json `check` 串起来的 `check:style-tokens`，以仓库根为当前目录、不带参数运行，
//    查的是当前目录下的文件。#1486 把 `check` 里除 test 以外的每一项单独跑过：下面三个位置都拦的只有它；
//    apps/board/src/ 根下那份，check:layout 也会拦。以后换成别的检查来拦，这里的名字跟着改。
// 2. 测试把当前工作目录（已跟踪与未忽略的文件，含未提交的改动）复制到临时目录，git 全部暂存，
//    node_modules 软链回仓库；在副本里新加一份 .css 并暂存后运行这一项：必须失败，并在输出里点出
//    违规文件（仓库相对路径，或相对 apps/board/src/ 的路径）；删掉这份 .css、只剩白名单 5 份后，同一项通过。
// 3. 只跑这一项，一次一个，不把 `check` 里别的检查一起开跑：那会拖慢同一台机器上的浏览器测试（#1486）。
//    要复制整个仓库、起真命令，所以放在 e2e 层。
// @reads-real-docs: 把当前工作目录整个复制到临时目录，复制时会读到文档
import { spawn } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { isEnoentError } from "../../quality/check-shared.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const NON_CHECK_PARTS: ReadonlySet<string> = new Set(["typecheck", "lint", "test"]);
const CSS_GUARD_PART = "check:style-tokens";
const BOARD_SRC_PREFIX = "apps/board/src/";
const COPY_BATCH_SIZE = 64;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const EXTRA_CSS_CONTENT = ".c4-legacy-extra {\n  display: flex;\n}\n";
const EXTRA_CSS = [
  "apps/board/src/conversation/messages/legacy-messages.css",
  "apps/board/src/agents/shell/legacy-shell.css",
  "apps/board/src/legacy.css",
] as const;

const PackageScriptsSchema = z.object({ scripts: z.record(z.string(), z.string()) });

interface CheckPart {
  readonly name: string;
  readonly command: string;
}

interface CommandOutcome {
  readonly code: number;
  readonly output: string;
}

const activePids = new Set<number>();

function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error: unknown) {
    // macOS 上进程组刚退出或处于回收态时 kill(-pid) 可能报 EPERM 而非 ESRCH，与仓库其它 process-tree 清理保持一致
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

function splitCommand(command: string): { readonly bin: string; readonly args: readonly string[] } {
  const [rawBin = "", ...args] = command.trim().split(/\s+/u);
  return { bin: rawBin === "node" ? process.execPath : rawBin, args };
}

function createOutputCollector(): { readonly push: (chunk: Buffer) => void; readonly read: () => string } {
  const chunks: Buffer[] = [];
  let total = 0;
  return {
    push(chunk: Buffer): void {
      if (total >= MAX_OUTPUT_BYTES) return;
      const slice = total + chunk.length > MAX_OUTPUT_BYTES ? chunk.subarray(0, MAX_OUTPUT_BYTES - total) : chunk;
      chunks.push(slice);
      total += slice.length;
    },
    read(): string {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

function runArgs(cwd: string, bin: string, args: readonly string[]): Promise<CommandOutcome> {
  const env = { ...process.env, PATH: `${join(cwd, "node_modules", ".bin")}${delimiter}${process.env["PATH"] ?? ""}` };
  return new Promise((resolveOutcome) => {
    const child = spawn(bin, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const pid = child.pid;
    if (pid !== undefined) activePids.add(pid);
    const stdout = createOutputCollector();
    const stderr = createOutputCollector();
    let settled = false;

    const cleanup = (): void => {
      if (pid !== undefined) activePids.delete(pid);
      killProcessGroup(pid);
    };

    const finish = (code: number, fallbackOutput = ""): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const body = `${stdout.read()}\n${stderr.read()}`;
      resolveOutcome({ code, output: fallbackOutput.length > 0 ? `${body}\n${fallbackOutput}` : body });
    };

    child.stdout.on("data", (chunk: Buffer) => { stdout.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr.push(chunk); });
    child.on("error", (error) => { finish(1, error.message); });
    child.on("close", (code) => { finish(code ?? 1); });
  });
}

function runIn(cwd: string, command: string): Promise<CommandOutcome> {
  const { bin, args } = splitCommand(command);
  return runArgs(cwd, bin, args);
}

async function mustRunArgs(cwd: string, bin: string, args: readonly string[]): Promise<string> {
  const outcome = await runArgs(cwd, bin, args);
  if (outcome.code !== 0) throw new Error(`${bin} ${args.join(" ")} 失败：${outcome.output}`);
  return outcome.output;
}

async function readCheckParts(): Promise<readonly CheckPart[]> {
  const { scripts } = parseJson(await readFile(join(REPO_ROOT, "package.json"), "utf8"), PackageScriptsSchema);
  const pick = (name: string): string => {
    const command = scripts[name];
    if (command === undefined) throw new Error(`package.json 缺少脚本 ${name}`);
    return command;
  };
  return pick("check")
    .split("&&")
    .map((part) => part.trim().replace(/^pnpm run /u, ""))
    .filter((name) => !NON_CHECK_PARTS.has(name))
    .map((name) => ({ name, command: pick(name) }));
}

async function entryKind(absPath: string): Promise<"file" | "other" | "missing"> {
  try {
    return (await lstat(absPath)).isFile() ? "file" : "other";
  } catch (err: unknown) {
    if (isEnoentError(err)) return "missing";
    throw err;
  }
}

async function copyRegularFile(copyRoot: string, relPath: string): Promise<void> {
  const source = join(REPO_ROOT, relPath);
  if ((await entryKind(source)) !== "file") return;
  await mkdir(dirname(join(copyRoot, relPath)), { recursive: true });
  await copyFile(source, join(copyRoot, relPath));
}

async function linkNodeModules(copyRoot: string): Promise<void> {
  const owners = ["."];
  for (const group of ["apps", "packages"]) {
    const entries = await readdir(join(REPO_ROOT, group), { withFileTypes: true });
    owners.push(...entries.filter((e) => e.isDirectory()).map((e) => `${group}/${e.name}`));
  }
  for (const owner of owners) {
    const target = join(REPO_ROOT, owner, "node_modules");
    if ((await entryKind(target)) !== "missing") await symlink(target, join(copyRoot, owner, "node_modules"));
  }
}

async function createRepoCopy(): Promise<string> {
  const copyRoot = await mkdtemp(join(tmpdir(), "orca-acceptance-657-copy-"));
  const listed = await mustRunArgs(REPO_ROOT, "git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
  const files = [...new Set(listed.split("\0").map((p) => p.trim()).filter((p) => p.length > 0))];
  for (let i = 0; i < files.length; i += COPY_BATCH_SIZE) {
    await Promise.all(files.slice(i, i + COPY_BATCH_SIZE).map((f) => copyRegularFile(copyRoot, f)));
  }
  await linkNodeModules(copyRoot);
  await mustRunArgs(copyRoot, "git", ["init", "-q"]);
  await writeFile(join(copyRoot, ".git", "info", "exclude"), "node_modules\n", "utf8");
  await mustRunArgs(copyRoot, "git", ["add", "-A"]);
  return copyRoot;
}

function mentionsPath(output: string, relPath: string): boolean {
  return output.includes(relPath) || output.includes(relPath.slice(BOARD_SRC_PREFIX.length));
}

function requireCssGuard(parts: readonly CheckPart[]): CheckPart {
  const guard = parts.find((part) => part.name === CSS_GUARD_PART);
  if (guard === undefined) throw new Error(`package.json 的 check 没有串上 ${CSS_GUARD_PART}`);
  return guard;
}

describe("#657 标准 3：apps/board/src/ 下新加 .css 时 pnpm run check 必须报", () => {
  let copyRoot: string | undefined;
  let checkParts: readonly CheckPart[] = [];

  beforeAll(async () => {
    checkParts = await readCheckParts();
    copyRoot = await createRepoCopy();
  });

  afterAll(async () => {
    for (const pid of activePids) killProcessGroup(pid);
    activePids.clear();
    if (copyRoot !== undefined) await rm(copyRoot, { recursive: true, force: true });
  });

  it("#657 标准 3：package.json 的 check 里有 typecheck、lint、test 以外的组成检查，管样式白名单的 check:style-tokens 也在里面", () => {
    expect(checkParts.length).toBeGreaterThan(0);
    expect(checkParts.filter((part) => part.command.trim().length === 0)).toEqual([]);
    expect(checkParts.map((part) => part.name)).toContain(CSS_GUARD_PART);
  });

  it.each(EXTRA_CSS)("#657 标准 3：新加 %s 时 check:style-tokens 失败并点出该路径，只剩白名单 5 份时同一项通过", async (relPath) => {
    if (copyRoot === undefined) throw new Error("仓库副本未建好");
    const root = copyRoot;
    const guard = requireCssGuard(checkParts);
    const absPath = join(root, relPath);
    await writeFile(absPath, EXTRA_CSS_CONTENT, "utf8");
    let flagged: CommandOutcome;
    try {
      await mustRunArgs(root, "git", ["add", "--", relPath]);
      flagged = await runIn(root, guard.command);
    } finally {
      await unlink(absPath);
      await mustRunArgs(root, "git", ["rm", "--cached", "--ignore-unmatch", "--", relPath]);
    }
    expect(flagged.code, `新加 ${relPath} 后 ${guard.name} 没有拦：\n${flagged.output}`).not.toBe(0);
    expect(mentionsPath(flagged.output, relPath), `${guard.name} 拦了，但没点出 ${relPath}：\n${flagged.output}`).toBe(true);
    const baseline = await runIn(root, guard.command);
    expect(baseline.code, `只剩白名单 5 份时 ${guard.name} 也没通过：\n${baseline.output}`).toBe(0);
  });
});
