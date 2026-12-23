// #229 验收预写：第 6 条（#568 提速：不复制整仓 1333 个文件 7 遍）。
// 五条目录检查（check:layout、check:deps 里的目录与命名规则）对 apps/board、apps/cli 打开、零报错；
// 两边各放一个 components/ 文件夹、一个 x-utils.ts、src/ 根上一个没登记的文件，各变红并点名。
// 全绿基线直接在真仓库上只读执行 package.json 里那两行脚本；6 条违反用例在带仓库真实规则配置的最小骨架临时仓库里，
// 照旧不经 pnpm、直接执行 package.json 里 check:layout 与 check:deps 那两行脚本。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { REAL_CHECK_FILES } from "../fixtures/layout-acceptance.e2e-helper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const WORK_PREFIX = join(tmpdir(), "orca-acceptance-229-");
const CHECK_SCRIPTS = ["check:layout", "check:deps"] as const;
const PackageScriptsSchema = z.object({ scripts: z.record(z.string(), z.string()) });
const MOD = "export const VALUE = 1;\n";
const OPENED_BLOCKS_FILE = "tools/layout/opened-blocks.ts";
const BLOCKS = ["apps/board", "apps/cli"] as const;

// 跟 tools/layout 的验收夹具用同一份名单；tools/layout/ 下的文件由 buildMinimalRepoPlan 整个目录列出来，这里不重复。
const BASE_REAL_CHECK_FILES: readonly string[] = [
  ...REAL_CHECK_FILES.filter((file) => !file.startsWith("tools/layout/")),
  "packages/contract/src/api-definition/parse-json.ts",
];

// 单子第 6 条点名的三种违反，两边各一次。x-utils.ts 放进单子定下的功能文件夹（看板 agents/、命令工具现有的 agents/），
// 免得被当成「根上没登记的文件」报出来而不是因为「说不清职责的词」。components/ 报的是文件夹本身。
const VIOLATIONS = [
  { label: "看板放 components/ 文件夹", file: "apps/board/src/components/ExtraPanel.tsx", named: "apps/board/src/components" },
  { label: "看板功能文件夹里放 x-utils.ts", file: "apps/board/src/agents/x-utils.ts", named: "apps/board/src/agents/x-utils.ts" },
  { label: "看板 src/ 根上放没登记的文件", file: "apps/board/src/unregistered-entry.ts", named: "apps/board/src/unregistered-entry.ts" },
  { label: "命令工具放 components/ 文件夹", file: "apps/cli/src/components/extra-panel.ts", named: "apps/cli/src/components" },
  { label: "命令工具功能文件夹里放 x-utils.ts", file: "apps/cli/src/agents/x-utils.ts", named: "apps/cli/src/agents/x-utils.ts" },
  { label: "命令工具 src/ 根上放没登记的文件", file: "apps/cli/src/unregistered-entry.ts", named: "apps/cli/src/unregistered-entry.ts" },
] as const;
const workDirs: string[] = [];

afterEach(async () => {
  for (const dir of workDirs.splice(0)) {
    if (dir.startsWith(WORK_PREFIX)) await rm(dir, { recursive: true, force: true });
  }
});

interface RunResult {
  readonly code: number;
  readonly output: string;
}

interface MinimalRepoPlan {
  readonly realFiles: readonly string[];
  readonly pkgDirs: readonly string[];
  readonly rootNodeModuleEntries: readonly string[];
}

let cachedMinimalPlan: Promise<MinimalRepoPlan> | undefined;

function runCommand(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => {
      resolveRun({ code: code ?? 1, output: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

async function writeFiles(repo: string, files: Readonly<Record<string, string>>): Promise<void> {
  await Promise.all(
    Object.entries(files).map(async ([rel, text]) => {
      const target = join(repo, rel);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, text);
    }),
  );
}

async function listWorkspaceDirs(): Promise<readonly string[]> {
  const groups = await Promise.all(
    (["apps", "packages"] as const).map(async (group) =>
      (await readdir(join(REPO_ROOT, group))).map((entry) => `${group}/${entry}`),
    ),
  );
  return groups.flat().filter((dir) => existsSync(join(REPO_ROOT, dir, "package.json"))).sort();
}

async function buildMinimalRepoPlan(): Promise<MinimalRepoPlan> {
  const [layoutEntries, pkgDirs, rootNm] = await Promise.all([
    readdir(join(REPO_ROOT, "tools/layout")),
    listWorkspaceDirs(),
    readdir(join(REPO_ROOT, "node_modules")),
  ]);
  const layoutFiles = layoutEntries
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => `tools/layout/${name}`);
  const pkgJsonFiles = pkgDirs.map((dir) => `${dir}/package.json`);
  return {
    realFiles: [...BASE_REAL_CHECK_FILES, ...layoutFiles, ...pkgJsonFiles],
    pkgDirs,
    rootNodeModuleEntries: rootNm.filter((name) => name !== "@orca-board"),
  };
}

function getMinimalRepoPlan(): Promise<MinimalRepoPlan> {
  cachedMinimalPlan ??= buildMinimalRepoPlan();
  return cachedMinimalPlan;
}

async function linkMinimalNodeModules(repo: string, plan: MinimalRepoPlan): Promise<void> {
  const scopeDir = join(repo, "node_modules", "@orca-board");
  await mkdir(scopeDir, { recursive: true });
  await Promise.all([
    ...plan.rootNodeModuleEntries.map((name) =>
      symlink(join(REPO_ROOT, "node_modules", name), join(repo, "node_modules", name)),
    ),
    ...plan.pkgDirs.map((dir) => {
      const pkgName = dir.split("/")[1] ?? dir;
      return symlink(`../../${dir}`, join(scopeDir, pkgName));
    }),
  ]);
}

// 最小真配置骨架仓库：拷入真实 package.json / tsconfig / .dependency-cruiser.mjs / tools/layout 全部规则与各子包 package.json，
// 子包只放合法最小入口空壳，apps/board 与 apps/cli 各放一个合法功能文件夹（使 src/ 根「已有子文件夹时严查未登记散文件」照常生效）。
async function makeMinimalRepoCopy(
  extraFiles: Readonly<Record<string, string>> = {},
): Promise<{ readonly repo: string; readonly isolatedDir: string }> {
  const [work, plan] = await Promise.all([mkdtemp(WORK_PREFIX), getMinimalRepoPlan()]);
  workDirs.push(work);
  const repo = join(work, "repo");
  await Promise.all(
    plan.realFiles.map(async (rel) => {
      const dst = join(repo, rel);
      await mkdir(dirname(dst), { recursive: true });
      await copyFile(join(REPO_ROOT, rel), dst);
    }),
  );
  const stubEntries = plan.pkgDirs
    .filter((dir) => dir !== "packages/contract")
    .map((dir): readonly [string, string] => [`${dir}/src/index.ts`, "export {};\n"]);
  await writeFiles(repo, {
    ...Object.fromEntries(stubEntries),
    "packages/contract/src/index.ts": 'export { parseJson } from "./api-definition/parse-json.ts";\n',
    "apps/board/src/agents/agent-item.ts": "export const BOARD_AGENT_ITEM = 1;\n",
    "apps/cli/src/agents/agent-item.ts": "export const CLI_AGENT_ITEM = 1;\n",
    ...extraFiles,
  });
  await linkMinimalNodeModules(repo, plan);
  await runCommand("git", ["init", "-q"], repo, process.env);
  await writeFiles(repo, { ".git/info/exclude": "node_modules\n" });
  return { repo, isolatedDir: join(work, "isolated") };
}

function checkEnv(cwd: string, isolatedDir: string): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
  return {
    ...inherited,
    PATH: [join(cwd, "node_modules", ".bin"), dirname(process.execPath), process.env["PATH"] ?? ""].join(delimiter),
    ORCA_HOME: join(isolatedDir, "orca-home"),
    HC_SESSION: `orca-acceptance-229-${String(process.pid)}`,
    XDG_CONFIG_HOME: join(isolatedDir, "xdg", "config"),
    XDG_DATA_HOME: join(isolatedDir, "xdg", "data"),
    XDG_STATE_HOME: join(isolatedDir, "xdg", "state"),
  };
}

// 不经 pnpm：在临时目录里跑 pnpm 会自动装依赖、顺着 node_modules 链接改坏本仓库。
async function executePackageCheckScripts(
  repo: string,
  isolatedDir: string,
): Promise<{ readonly failed: boolean; readonly output: string }> {
  const { scripts } = parseJson(await readFile(join(repo, "package.json"), "utf8"), PackageScriptsSchema);
  const env = checkEnv(repo, isolatedDir);
  const results = await Promise.all(
    CHECK_SCRIPTS.map(async (name) => {
      const script = scripts[name];
      if (script === undefined || /\bpnpm\b/u.test(script)) {
        throw new Error(`package.json 的 ${name} 必须存在且不再调用 pnpm（验收测试直接执行这一行）：${String(script)}`);
      }
      const result = await runCommand("sh", ["-c", script], repo, env);
      return { failed: result.code !== 0, output: `\n[${name} exit ${String(result.code)}]\n${result.output}` };
    }),
  );
  return { failed: results.some((r) => r.failed), output: results.map((r) => r.output).join("") };
}

async function runMinimalRepoChecks(
  extraFiles: Readonly<Record<string, string>>,
): Promise<{ readonly failed: boolean; readonly output: string }> {
  const { repo, isolatedDir } = await makeMinimalRepoCopy(extraFiles);
  await runCommand("git", ["add", "-A"], repo, process.env);
  return executePackageCheckScripts(repo, isolatedDir);
}

// 已打开块的清单就是 tools/layout/opened-blocks.ts（#210 验收已认定）；照里面 "packages/host-runtime" 那一行的写法认一块一行。
const LIST_ANCHOR = "packages/host-runtime";

interface ListLine {
  readonly file: string;
  readonly lines: readonly string[];
  readonly index: number;
  readonly prefix: string;
}

function blockToken(block: string): RegExp {
  return new RegExp(`(?<![\\w./-])${block.replaceAll("/", "\\/")}(?![\\w/-])`, "u");
}

async function findListAnchor(repo: string): Promise<ListLine> {
  const file = join(repo, OPENED_BLOCKS_FILE);
  const lines = (await readFile(file, "utf8")).split("\n");
  const hits: number[] = [];
  lines.forEach((line, index) => {
    if (blockToken(LIST_ANCHOR).test(line) && !/^\s*(?:\/\/|\/?\*|#)/u.test(line)) hits.push(index);
  });
  const [index] = hits;
  if (hits.length !== 1 || index === undefined) {
    throw new Error(`${OPENED_BLOCKS_FILE} 里含 "${LIST_ANCHOR}" 的非注释行应恰好 1 行，实际 ${String(hits.length)} 行`);
  }
  const line = lines[index] ?? "";
  const match = blockToken(LIST_ANCHOR).exec(line);
  return { file, lines, index, prefix: line.slice(0, match?.index ?? 0).trimStart() };
}

function isListed(anchor: ListLine, block: string): boolean {
  return anchor.lines.some((line) => line.trimStart().startsWith(anchor.prefix + block) && blockToken(block).test(line));
}

function linesMentioning(output: string, needle: string): string[] {
  return output.split("\n").filter((line) => line.includes(needle));
}

it.each(BLOCKS)("第 6 条：%s 登记在 tools/layout/opened-blocks.ts 的已打开块清单里", async (block) => {
  const anchor = await findListAnchor(REPO_ROOT);
  expect(isListed(anchor, block), `${OPENED_BLOCKS_FILE} 里还没有 "${block}" 这一行`).toBe(true);
});

it("第 6 条：apps/board、apps/cli 都打开时，在真仓库上整仓 check:layout 和 check:deps 零报错", async () => {
  const anchor = await findListAnchor(REPO_ROOT);
  const unopened = BLOCKS.filter((block) => !isListed(anchor, block));
  expect(unopened, `${OPENED_BLOCKS_FILE} 尚未打开：${unopened.join("、")}`).toEqual([]);
  const work = await mkdtemp(WORK_PREFIX);
  workDirs.push(work);
  const result = await executePackageCheckScripts(REPO_ROOT, join(work, "isolated"));
  expect(result.failed, result.output).toBe(false);
});

it.each(VIOLATIONS)("第 6 条：故意违反——$label（$file），检查变红并点名", async ({ file, named }) => {
  const result = await runMinimalRepoChecks({ [file]: MOD });
  expect(result.failed, result.output).toBe(true);
  expect(linesMentioning(result.output, named), result.output).not.toEqual([]);
});
