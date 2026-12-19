// #657 验收预写（e2e：复制仓库、跑 package.json `check` 的真实组成命令）。
// 标准 3：apps/board/src/ 下的 .css 只准白名单 5 份（styles.css、shared/tokens.css、agents/shell/shell-drawer.css、
// shared/markdown/safe-markdown.css、terminals/screen/terminal-screen.css），新加一份必须被 `pnpm run check` 拦下。
// 测试假定的约定，只认外面看得到的行为：
// 1. 防回潮检查是 package.json `check` 串起来的某个组成命令（typecheck、lint、test 以外的那些独立检查），
//    以仓库根为当前目录、不带参数运行，查的是当前目录下的文件。
// 2. 测试把当前工作目录（已跟踪与未忽略的文件，含未提交的改动）复制到临时目录，git 全部暂存，
//    node_modules 软链回仓库；在副本里新加一份 .css 并暂存后运行这些命令：至少有一项失败，并在输出里点出
//    违规文件（仓库相对路径，或相对 apps/board/src/ 的路径）；删掉这份 .css、只剩白名单 5 份后，同一项通过。
// 3. 这些命令一次要起十几个进程，超出 integration 层 5 秒限时，所以放在 e2e 层（20 秒）。
import { execFile } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { isEnoentError } from "../../quality/check-shared.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const NON_CHECK_PARTS: ReadonlySet<string> = new Set(["typecheck", "lint", "test"]);
const BOARD_SRC_PREFIX = "apps/board/src/";
const COPY_BATCH_SIZE = 64;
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

function runIn(cwd: string, command: string): Promise<CommandOutcome> {
  const [bin = "", ...args] = command.trim().split(/\s+/u);
  const env = { ...process.env, PATH: `${join(cwd, "node_modules", ".bin")}${delimiter}${process.env["PATH"] ?? ""}` };
  return new Promise((resolveOutcome) => {
    execFile(bin === "node" ? process.execPath : bin, args, { cwd, env, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      resolveOutcome({ code, output: `${stdout}\n${stderr}` });
    });
  });
}

async function mustRun(cwd: string, command: string): Promise<string> {
  const outcome = await runIn(cwd, command);
  if (outcome.code !== 0) throw new Error(`${command} 失败：${outcome.output}`);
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
  const listed = await mustRun(REPO_ROOT, "git ls-files --cached --others --exclude-standard -z");
  const files = [...new Set(listed.split("\0").map((p) => p.trim()).filter((p) => p.length > 0))];
  for (let i = 0; i < files.length; i += COPY_BATCH_SIZE) {
    await Promise.all(files.slice(i, i + COPY_BATCH_SIZE).map((f) => copyRegularFile(copyRoot, f)));
  }
  await linkNodeModules(copyRoot);
  await mustRun(copyRoot, "git init -q");
  await writeFile(join(copyRoot, ".git", "info", "exclude"), "node_modules\n", "utf8");
  await mustRun(copyRoot, "git add -A");
  return copyRoot;
}

function mentionsPath(output: string, relPath: string): boolean {
  return output.includes(relPath) || output.includes(relPath.slice(BOARD_SRC_PREFIX.length));
}

async function runParts(cwd: string, parts: readonly CheckPart[]): Promise<readonly (CheckPart & CommandOutcome)[]> {
  const outcomes = await Promise.all(parts.map((part) => runIn(cwd, part.command)));
  return parts.map((part, idx) => ({ ...part, ...(outcomes[idx] ?? { code: 1, output: "" }) }));
}

describe("#657 标准 3：apps/board/src/ 下新加 .css 时 pnpm run check 必须报", () => {
  let copyRoot: string | undefined;
  let checkParts: readonly CheckPart[] = [];

  beforeAll(async () => {
    checkParts = await readCheckParts();
    copyRoot = await createRepoCopy();
  });

  afterAll(async () => {
    if (copyRoot !== undefined) await rm(copyRoot, { recursive: true, force: true });
  });

  it("#657 标准 3：package.json 的 check 里有 typecheck、lint、test 以外的组成检查", () => {
    expect(checkParts.length).toBeGreaterThan(0);
    expect(checkParts.filter((part) => part.command.trim().length === 0)).toEqual([]);
  });

  it.each(EXTRA_CSS)("#657 标准 3：新加 %s 时某项组成检查失败并点出该路径，只剩白名单 5 份时同一项通过", async (relPath) => {
    if (copyRoot === undefined) throw new Error("仓库副本未建好");
    const root = copyRoot;
    const absPath = join(root, relPath);
    await writeFile(absPath, EXTRA_CSS_CONTENT, "utf8");
    let flagging: readonly CheckPart[];
    try {
      await mustRun(root, "git add -A");
      const withExtra = await runParts(root, checkParts);
      flagging = withExtra.filter((o) => o.code !== 0 && mentionsPath(o.output, relPath));
    } finally {
      await unlink(absPath);
      await mustRun(root, "git add -A");
    }
    expect(flagging.map((part) => part.name), `没有任何组成检查点出 ${relPath}`).not.toEqual([]);
    const baseline = await runParts(root, flagging);
    const passingWithoutExtra = baseline.filter((o) => o.code === 0).map((o) => o.name);
    expect(passingWithoutExtra, `点出 ${relPath} 的检查在只剩白名单 5 份时也没通过`).not.toEqual([]);
  });
});
