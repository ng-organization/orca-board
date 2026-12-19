// #889 验收（e2e 项目）：E2E 全局只打包一次看板（只读产物），非 E2E 不打包。
// AC1（本进程）：e2e 测试进程拿到 ORCA_TEST_PREBUILT_BOARD_DIST，它在系统 tmpdir() 里、不是仓库 apps/board/dist、有 index.html，
//   目录和全部文件都没有写权限，往里写（追加 index.html、新建文件）被系统拒绝，原产物不变。
// AC1（子 vitest）：只跑 e2e project、两个小探针测试文件，TMPDIR 换到本测试 mkdtemp 建的空目录：两个文件看到同一个产物目录、
//   它在这个 TMPDIR 里，那时 TMPDIR 里只有这一份看板（只打包一次）；子 vitest 退出后产物目录已清理；仓库 apps/board/dist 没被动过。
// AC2（子 vitest）：只跑 unit 或只跑 integration project 时，探针看到 ORCA_TEST_PREBUILT_BOARD_DIST 未设置、TMPDIR 里没有打出看板。
// 探针文件见 board-prebuilt-probe-test-fixture.ts。子 vitest 的环境照搬本进程（测试运行器已隔离过的 HOME、XDG 目录），
// 去掉 VITEST* 和本进程拿到的 ORCA_TEST_PREBUILT_BOARD_DIST（要看子 vitest 自己设没设），只换 TMPDIR、加探针报告目录；
// 子进程超时直接杀掉；删目录只删 mkdtemp 返回、前缀核对过的路径（删前先把只读目录改回可写）。
import { spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import {
  PREBUILT_BOARD_DIST_ENV,
  PREBUILT_PROBE_OUT_ENV,
  PrebuiltProbeReportSchema,
  findIndexHtmlDirs,
  type PrebuiltProbeReport,
} from "./board-prebuilt-probe-test-fixture.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const VITEST_CLI = join(REPO, "node_modules", "vitest", "vitest.mjs");
const REPO_BOARD_DIST = join(REPO, "apps", "board", "dist");
const PROBE_DIR = "tools/testing/headless-browser";
const WORK_PREFIX = join(tmpdir(), "orca-889-prebuilt-");
const CHILD_TIMEOUT_MS = 18_000;
const WRITE_DENIED_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM", "EROFS"]);

const workDirs: string[] = [];

interface ProbeWork {
  readonly tmp: string;
  readonly reports: string;
}

interface ChildRun {
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly output: string;
}

function makeTreeWritable(path: string): void {
  const info = lstatSync(path);
  if (!info.isDirectory()) return;
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) makeTreeWritable(join(path, name));
}

afterEach(async () => {
  for (const dir of workDirs.splice(0)) {
    if (!dir.startsWith(WORK_PREFIX) || !existsSync(dir)) continue;
    makeTreeWritable(dir);
    await rm(dir, { recursive: true, force: true });
  }
});

/** 解开符号链接后的绝对路径；路径已不存在时解开最近的已存在上级。 */
function realOf(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  while (!existsSync(current) && dirname(current) !== current) {
    tail.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...tail);
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  const rel = relative(ancestor, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isStrictlyInside(candidate: string, ancestor: string): boolean {
  return candidate !== ancestor && isSameOrInside(candidate, ancestor);
}

/** 目录本身和下面所有文件、子目录里还带写权限位的（相对路径，目录本身记作 "."）。 */
function writableEntries(root: string): string[] {
  const found: string[] = [];
  const visit = (path: string): void => {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return;
    if ((info.mode & 0o222) !== 0) {
      const rel = relative(root, path);
      found.push(rel === "" ? "." : rel);
    }
    if (info.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path, name));
    }
  };
  visit(root);
  return found;
}

function writeOutcome(action: () => void): string {
  try {
    action();
    return "written";
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && typeof err.code === "string") {
      return WRITE_DENIED_CODES.has(err.code) ? "denied" : err.code;
    }
    throw err;
  }
}

/** 追加空内容（就算没拒绝也不改内容）、新建一个文件（没拒绝就立刻删掉），看系统拒不拒绝。 */
function tryWritesInto(dist: string): { readonly appendToIndex: string; readonly createFile: string } {
  const probeFile = join(dist, `orca-889-write-probe-${String(process.pid)}.txt`);
  const createFile = writeOutcome(() => {
    writeFileSync(probeFile, "x", { flag: "wx" });
  });
  if (createFile === "written") unlinkSync(probeFile);
  const appendToIndex = writeOutcome(() => {
    appendFileSync(join(dist, "index.html"), "");
  });
  return { appendToIndex, createFile };
}

interface RepoDistState {
  readonly exists: boolean;
  readonly dirMtimeMs: number | null;
  readonly indexMtimeMs: number | null;
}

function repoBoardDistState(): RepoDistState {
  const index = join(REPO_BOARD_DIST, "index.html");
  return {
    exists: existsSync(REPO_BOARD_DIST),
    dirMtimeMs: existsSync(REPO_BOARD_DIST) ? statSync(REPO_BOARD_DIST).mtimeMs : null,
    indexMtimeMs: existsSync(index) ? statSync(index).mtimeMs : null,
  };
}

async function makeProbeWork(): Promise<ProbeWork> {
  const root = await mkdtemp(WORK_PREFIX);
  workDirs.push(root);
  const work = { tmp: join(root, "tmp"), reports: join(root, "reports") };
  await mkdir(work.tmp);
  await mkdir(work.reports);
  return work;
}

function childEnv(work: ProbeWork): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST") && key !== PREBUILT_BOARD_DIST_ENV),
  );
  return { ...inherited, TMPDIR: work.tmp, [PREBUILT_PROBE_OUT_ENV]: work.reports };
}

function runChildVitest(project: string, files: readonly string[], work: ProbeWork): Promise<ChildRun> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [VITEST_CLI, "run", "--root", REPO, "--project", project, ...files], {
      cwd: REPO,
      env: childEnv(work),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: CHILD_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    child.once("error", fail);
    child.once("close", (code, signal) => { done({ code, timedOut: signal === "SIGKILL", output }); });
  });
}

function outputTail(text: string, lines = 40): string {
  return text.split("\n").filter((line) => line.trim() !== "").slice(-lines).join("\n").slice(-3_000);
}

async function readReports(dir: string): Promise<Record<string, PrebuiltProbeReport>> {
  const reports: Record<string, PrebuiltProbeReport> = {};
  for (const name of (await readdir(dir)).sort()) {
    if (!name.endsWith(".json")) continue;
    reports[name.slice(0, -".json".length)] = parseJson(await readFile(join(dir, name), "utf8"), PrebuiltProbeReportSchema);
  }
  return reports;
}

describe("#889 AC1 e2e 运行全局只打包一次看板到 tmpdir() 里的只读目录、跑完清理、不碰仓库 apps/board/dist", () => {
  it("#889 AC1 e2e 测试进程拿到 ORCA_TEST_PREBUILT_BOARD_DIST：在系统 tmpdir() 里、不是仓库 apps/board/dist、有 index.html、目录和文件全只读，写入被系统拒绝且原产物不变", () => {
    const dist = process.env[PREBUILT_BOARD_DIST_ENV];
    expect(dist, `${PREBUILT_BOARD_DIST_ENV} is not set in this e2e test process`).toBeTypeOf("string");
    const distDir = resolve(dist ?? "");
    const index = join(distDir, "index.html");
    expect(existsSync(index), `no index.html in ${distDir}`).toBe(true);
    const realDist = realpathSync(distDir);
    expect(isStrictlyInside(realDist, realOf(tmpdir())), `${realDist} is not inside tmpdir()`).toBe(true);
    expect(isSameOrInside(realDist, realOf(REPO_BOARD_DIST)), `${realDist} is the repo apps/board/dist`).toBe(false);
    const indexBefore = readFileSync(index);
    expect(writableEntries(distDir)).toEqual([]);
    expect(tryWritesInto(distDir)).toEqual({ appendToIndex: "denied", createFile: "denied" });
    expect(readFileSync(index).equals(indexBefore)).toBe(true);
  });

  it("#889 AC1 子 vitest 只跑 e2e：两个测试文件看到 TMPDIR 里同一个产物目录、那时 TMPDIR 里只有这一份看板；跑完该目录已清理；仓库 apps/board/dist 没被动过", async () => {
    const work = await makeProbeWork();
    const repoDistBefore = repoBoardDistState();
    const run = await runChildVitest(
      "e2e",
      [`${PROBE_DIR}/board-prebuilt-probe.e2e.test.ts`, `${PROBE_DIR}/board-prebuilt-probe-peer.e2e.test.ts`],
      work,
    );
    expect({ code: run.code, timedOut: run.timedOut }, outputTail(run.output)).toEqual({ code: 0, timedOut: false });
    const reports = await readReports(work.reports);
    expect(Object.keys(reports), outputTail(run.output)).toEqual(["e2e-a", "e2e-b"]);
    const dists = [...new Set(Object.values(reports).map((report) => report.dist))];
    expect(dists, "both e2e test files must see one and the same prebuilt dir").toHaveLength(1);
    const dist = dists[0] ?? null;
    expect(dist, `${PREBUILT_BOARD_DIST_ENV} was not set in the child e2e run`).not.toBeNull();
    const realDist = realOf(dist ?? "");
    expect(isStrictlyInside(realDist, realOf(work.tmp)), `${realDist} is not inside the child's tmpdir()`).toBe(true);
    expect(Object.values(reports).map((report) => report.indexHtmlDirs.map(realOf))).toEqual([[realDist], [realDist]]);
    expect(existsSync(dist ?? ""), `prebuilt dir ${dist ?? ""} still exists after the e2e run ended`).toBe(false);
    expect(findIndexHtmlDirs(work.tmp)).toEqual([]);
    expect(repoBoardDistState()).toEqual(repoDistBefore);
  });
});

const NON_E2E_RUNS = [
  { project: "unit", file: "board-prebuilt-probe.test.ts" },
  { project: "integration", file: "board-prebuilt-probe.integration.test.ts" },
] as const;

describe("#889 AC2 只跑 unit 或 integration project 时不打包看板", () => {
  it.each(NON_E2E_RUNS)("#889 AC2 子 vitest 只跑 $project：ORCA_TEST_PREBUILT_BOARD_DIST 未设置、TMPDIR 里没打出看板、仓库 apps/board/dist 没被动过", async ({ project, file }) => {
    const work = await makeProbeWork();
    const repoDistBefore = repoBoardDistState();
    const run = await runChildVitest(project, [`${PROBE_DIR}/${file}`], work);
    expect({ code: run.code, timedOut: run.timedOut }, outputTail(run.output)).toEqual({ code: 0, timedOut: false });
    const reports = await readReports(work.reports);
    expect(Object.keys(reports), outputTail(run.output)).toEqual([project]);
    const report = reports[project];
    expect({ dist: report?.dist, builtBoards: report?.indexHtmlDirs }).toEqual({ dist: null, builtBoards: [] });
    expect(findIndexHtmlDirs(work.tmp)).toEqual([]);
    expect(repoBoardDistState()).toEqual(repoDistBefore);
  });
});
