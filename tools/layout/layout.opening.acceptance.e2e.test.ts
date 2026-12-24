// #195 验收预写：第 1、5 条（按块打开）。第 1 条的「主干零报错」在当前真实仓库上进程内跑全仓 checkLayout 和 dependency-cruiser；
// 其余在小的临时工作区里用仓库真实规则跑进程内检查（不再反复拷贝 tools/ 和起子进程）。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  cleanupWorkDirs,
  createSmallLayoutRepo,
  findListAnchor,
  isListed,
  openBlocksInTempRepo,
  runSmallChecksInProcess,
  writeFiles,
} from "../testing/fixtures/layout-acceptance.e2e-helper.ts";

const WORK_PREFIX = join(tmpdir(), "orca-acceptance-195-");
const workDirs: string[] = [];

afterEach(async () => {
  await cleanupWorkDirs(workDirs, WORK_PREFIX);
});

function linesMentioning(output: string, needle: string): string[] {
  return output.split("\n").filter((line) => line.includes(needle));
}

async function pickUnopenedBlock(repo: string, candidates: readonly string[]): Promise<string> {
  const anchor = await findListAnchor(repo);
  const block = candidates.find((candidate) => !isListed(anchor, candidate));
  if (block === undefined) throw new Error(`候选块都已打开，本条该随 #160 最后一步一起改：${candidates.join("、")}`);
  return block;
}

const MOD = "export const VALUE = 1;\n";
const UNOPENED_CANDIDATES = ["packages/outbound-args", "packages/leak-scan", "packages/contract", "apps/cli", "apps/board", "apps/server"];

// 第 1 条的「主干（本仓库现状）上 check:layout 和 check:deps 零报错」删掉了（重复，#1743），同样的检查在这两处：
// - tools/layout/layout.packages.acceptance.e2e.test.ts「第 4 条：packages/ 下所有包都打开时，整仓 check:layout 和 check:deps 零报错」
// - tools/testing/tools-tree/tools-layout.acceptance.e2e.test.ts「第 6 条：tools 打开时，在真仓库上整仓 check:layout 和 check:deps 零报错」

it("第 1 条：host-runtime 已打开——components/ 放进 host-runtime 变红；同样放进没打开的 apps/server 不查、照样绿", async () => {
  const small = await createSmallLayoutRepo({ prefix: WORK_PREFIX, includeHostRuntime: true });
  workDirs.push(small.work);
  await writeFiles(small.repo, { "apps/server/src/components/port-view.ts": MOD });
  const unopened = await runSmallChecksInProcess(small);
  expect(unopened.failed, unopened.output).toBe(false);
  await writeFiles(small.repo, { "packages/host-runtime/src/components/port-view.ts": MOD });
  const opened = await runSmallChecksInProcess(small);
  expect(opened.failed, opened.output).toBe(true);
  expect(opened.output).toContain("host-runtime/src/components");
  expect(linesMentioning(opened.output, "apps/server/src/components")).toEqual([]);
});

it("第 5 条：照 host-runtime 那行在已打开块清单里加一行，新块立刻开始查（同一个 -utils 文件从不报变成报）", async () => {
  const small = await createSmallLayoutRepo({ prefix: WORK_PREFIX, includeHostRuntime: true });
  workDirs.push(small.work);
  const block = await pickUnopenedBlock(small.repo, UNOPENED_CANDIDATES);
  await writeFiles(small.repo, { [`${block}/src/sample-utils.ts`]: MOD });
  const before = await runSmallChecksInProcess(small);
  expect(before.failed, before.output).toBe(false);
  expect(linesMentioning(before.output, "sample-utils")).toEqual([]);
  await openBlocksInTempRepo(small, [block]);
  const after = await runSmallChecksInProcess(small);
  expect(after.failed, after.output).toBe(true);
  expect(after.output).toContain(`${block}/src/sample-utils`);
});

// 验收打回（#248 标准 2「反例探针改用小样本目录的：用的仍是仓库真实的规则配置」）：
// 上面第 5 条把清单当参数交给进程内的 checkLayout，不再经过真实 check:layout 自己读 tools/layout/opened-blocks.ts 那一步。
// 复现：把 tools/layout/block-layout-check.ts 的默认清单换成写死的一份（真实检查不再读清单文件），
// 主干上的第 5 条变红，本 PR 的第 5 条照样绿。这一条在小样本目录里直接跑 package.json 里真实的 check:layout 那一行。
interface RealRun {
  readonly code: number;
  readonly output: string;
}

function runInRepo(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<RealRun> {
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

async function runRealCheckLayout(repo: string, work: string): Promise<RealRun> {
  const [{ parseJson }, { z }] = await Promise.all([import("@orca-board/contract"), import("zod")]);
  const { scripts } = parseJson(
    await readFile(join(repo, "package.json"), "utf8"),
    z.object({ scripts: z.record(z.string(), z.string()) }),
  );
  const script = scripts["check:layout"];
  if (script === undefined || /\bpnpm\b/u.test(script)) {
    throw new Error(`package.json 的 check:layout 必须存在且不调用 pnpm：${String(script)}`);
  }
  if (!existsSync(join(repo, ".git"))) {
    await runInRepo("git", ["init", "-q"], repo, process.env);
    await writeFiles(repo, { ".git/info/exclude": "node_modules\n" });
  }
  await runInRepo("git", ["add", "-A"], repo, process.env);
  const sandbox = join(work, "sandbox");
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
  return runInRepo("sh", ["-c", script], repo, {
    ...inherited,
    PATH: [join(repo, "node_modules", ".bin"), process.env["PATH"] ?? ""].join(delimiter),
    ORCA_HOME: join(sandbox, "orca-home"),
    XDG_CONFIG_HOME: join(sandbox, "xdg", "config"),
    XDG_DATA_HOME: join(sandbox, "xdg", "data"),
    XDG_STATE_HOME: join(sandbox, "xdg", "state"),
  });
}

it("验收打回（#248 标准 2）：第 5 条的小样本目录带仓库真实的规则配置——在里面直接跑真实的 check:layout，清单加一行后新块从不报变成报", async () => {
  const small = await createSmallLayoutRepo({ prefix: WORK_PREFIX, includeHostRuntime: true });
  workDirs.push(small.work);
  const block = await pickUnopenedBlock(small.repo, UNOPENED_CANDIDATES);
  await writeFiles(small.repo, { [`${block}/src/sample-utils.ts`]: MOD });
  const before = await runRealCheckLayout(small.repo, small.work);
  expect(before.code, before.output).toBe(0);
  expect(linesMentioning(before.output, "sample-utils")).toEqual([]);
  await openBlocksInTempRepo(small, [block]);
  const after = await runRealCheckLayout(small.repo, small.work);
  expect(after.code, after.output).not.toBe(0);
  expect(after.output).toContain(`${block}/src/sample-utils`);
});
