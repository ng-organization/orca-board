// 复现检查（check-bug-regression.ts）的演示仓：一次 git fast-import 建好「旧代码」和各条假改动分支，
// 再从命令行跑检查，只看退出码和输出。
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CHECK_SCRIPT = join(import.meta.dirname, "check-bug-regression.ts");
const BASE_BRANCH = "demo-main";

/** 演示改动所在的目录（在 Vitest 的收录范围内）。 */
const DEMO_DIR = "packages/contract/src/demo-replay";

export interface DemoBranch {
  readonly name: string;
  /** 路径与内容；路径不带 `/` 开头的写法按 DEMO_DIR 下算，`repo:` 开头的按仓库根算。 */
  readonly files: Readonly<Record<string, string>>;
  /** 不是 UTF-8 文本的文件，按字节原样提交。 */
  readonly binaryFiles?: Readonly<Record<string, readonly number[]>>;
}

interface CheckResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** 检查退出后还留在临时目录里的回放工作树。 */
  readonly leftoverTempDirs: readonly string[];
}

/** 跑检查前弄坏某份文件的 git 对象：整个删掉，或只留开头几个字节。 */
export interface DemoDamage {
  /** 弄坏哪一边的文件：默认是假改动分支，`base` 是旧代码。 */
  readonly side?: "base";
  /** 写法同 `DemoBranch.files` 的路径。 */
  readonly path: string;
  readonly how: "missing" | "truncated";
}

export interface DemoRepo {
  readonly check: (branch: string, damage?: DemoDamage) => Promise<CheckResult>;
  readonly dispose: () => Promise<void>;
}

function repoPath(path: string): string {
  return path.startsWith("repo:") ? path.slice("repo:".length) : `${DEMO_DIR}/${path}`;
}

async function runGit(cwd: string, args: readonly string[], stdin?: string): Promise<string> {
  const res = await spawnCommand({
    bin: "git",
    args,
    cwd,
    env: process.env,
    ...(stdin !== undefined ? { stdin } : {}),
  });
  if (res.code !== 0) throw new Error(`git ${args.join(" ")} 失败：${res.stderr}`);
  return res.stdout.trim();
}

function data(content: string): readonly string[] {
  return [`data ${String(Buffer.byteLength(content, "utf8"))}`, content];
}

async function commitStream(params: {
  readonly repoDir: string;
  readonly scratchDir: string;
  readonly branch: DemoBranch;
  readonly from: string;
  readonly mark?: number;
}): Promise<string> {
  const lines = [
    `commit refs/heads/${params.branch.name}`,
    ...(params.mark === undefined ? [] : [`mark :${String(params.mark)}`]),
    "committer Test Bot <test@example.com> 1700000000 +0000",
    ...data(params.branch.name),
    `from ${params.from}`,
  ];
  for (const [path, content] of Object.entries(params.branch.files)) {
    lines.push(`M 100644 inline ${repoPath(path)}`, ...data(content));
  }
  for (const [index, [path, bytes]] of Object.entries(params.branch.binaryFiles ?? {}).entries()) {
    const source = join(params.scratchDir, `${String(index)}.bin`);
    await writeFile(source, Uint8Array.from(bytes));
    const sha = await runGit(params.repoDir, ["hash-object", "-w", source]);
    lines.push(`M 100644 ${sha} ${repoPath(path)}`);
  }
  return `${lines.join("\n")}\n`;
}

async function damageObject(repoDir: string, branch: string, damage: DemoDamage): Promise<void> {
  const oid = await runGit(repoDir, ["rev-parse", `${branch}:${repoPath(damage.path)}`]);
  const objectPath = join(repoDir, "objects", oid.slice(0, 2), oid.slice(2));
  const head = (await readFile(objectPath)).subarray(0, 20);
  await rm(objectPath);
  if (damage.how === "truncated") await writeFile(objectPath, head);
}

/** 在当前 HEAD 上叠一层「旧代码」，每条假改动各是它的一个分支。 */
export async function createDemoRepo(
  baseFiles: Readonly<Record<string, string>>,
  branches: readonly DemoBranch[],
): Promise<DemoRepo> {
  const root = await mkdtemp(join(tmpdir(), "orca-bug-replay-demo-"));
  const repoDir = join(root, "base.git");
  await runGit(REPO_ROOT, ["clone", "--bare", "--shared", REPO_ROOT, repoDir]);
  const base: DemoBranch = { name: BASE_BRANCH, files: baseFiles };
  const streams = [await commitStream({ repoDir, scratchDir: root, branch: base, from: "HEAD", mark: 1 })];
  for (const branch of branches) {
    streams.push(await commitStream({ repoDir, scratchDir: root, branch, from: ":1" }));
  }
  await runGit(repoDir, ["fast-import"], streams.join(""));

  return {
    check: async (branch, damage) => {
      // 每次跑用自己的一份裸仓，免得临时工作树的登记互相撞名。
      const runDir = await mkdtemp(join(root, "run-"));
      await cp(repoDir, runDir, { recursive: true });
      if (damage !== undefined) await damageObject(runDir, damage.side === "base" ? BASE_BRANCH : branch, damage);
      const tempDir = await mkdtemp(join(root, "tmp-"));
      const res = await spawnCommand({
        bin: process.execPath,
        args: [CHECK_SCRIPT, "--cwd", runDir, "--base", BASE_BRANCH, "--head", branch],
        cwd: REPO_ROOT,
        env: { ...process.env, GITHUB_STEP_SUMMARY: "", TMPDIR: tempDir },
      });
      const leftoverTempDirs = (await readdir(tempDir)).filter((name) => name.startsWith("orca-bug-regression-"));
      return { code: res.code, stdout: res.stdout, stderr: res.stderr, leftoverTempDirs };
    },
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

/** 一份只含一条 `it` 的演示测试。 */
export function demoTest(params: {
  readonly imports?: readonly string[];
  readonly setup?: readonly string[];
  readonly name: string;
  readonly body: string;
}): string {
  return [
    'import { expect, it } from "vitest";',
    ...(params.imports ?? []),
    ...(params.setup ?? []),
    `it(${JSON.stringify(params.name)}, async () => {`,
    `  ${params.body}`,
    "});",
    "",
  ].join("\n");
}

export const READ_HERE_IMPORTS: readonly string[] = [
  'import { readFileSync } from "node:fs";',
  'import { join } from "node:path";',
];
