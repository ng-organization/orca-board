// #1570 验收测试（e2e 项目）：并发夹具收尾 disposeWorkspace 要先等整组进程空了再删目录。
// 只看外部行为（进程号、进程组、目录是否存在），不改现有底座，也不跑 `pnpm test` 套娃。
// 现在的底座只对 exitCode() === undefined 的套杀进程组、只等主进程退出就直接删目录；
// 主进程已经退出、子进程还在往工作区里写时，收尾返回后子进程和进程组都还活着，本条在断言上必红。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  createWorkspace,
  disposeWorkspace,
  type Suite,
  type Workspace,
} from "./test-concurrency.acceptance.e2e-helper.ts";

const WAIT_MS = 5_000;
const CTRL_PREFIX = "orca-1570-ctrl-";

let activeWork: Workspace | undefined;
let activeCtrl: string | undefined;
const ownedGroupPids = new Set<number>();

function isTargetAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
    throw err;
  }
}

function forceKillGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch (err: unknown) {
    if (!(err instanceof Error && "code" in err && err.code === "ESRCH")) throw err;
  }
}

function trackDetachedProcess(child: ChildProcess): number {
  const pid = child.pid;
  if (pid === undefined) throw new Error("failed to spawn detached test process");
  ownedGroupPids.add(pid);
  return pid;
}

function readPidFile(path: string): number | undefined {
  if (!existsSync(path)) return undefined;
  const parsed = Number(readFileSync(path, "utf8").trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function lateWriterChildSource(targetDir: string, pidFile: string, readyFile: string): string {
  return [
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    `const targetDir = ${JSON.stringify(targetDir)};`,
    `const pidFile = ${JSON.stringify(pidFile)};`,
    `const readyFile = ${JSON.stringify(readyFile)};`,
    'writeFileSync(pidFile, String(process.pid), "utf8");',
    'let seq = 0;',
    "const writeTick = () => {",
    "  try {",
    "    mkdirSync(targetDir, { recursive: true });",
    '    writeFileSync(join(targetDir, "tick.txt"), String(seq++), "utf8");',
    '    if (seq === 1) writeFileSync(readyFile, "ready", "utf8");',
    "  } catch {",
    "    // 工作区被删掉时继续重试写入，模拟晚退进程持续写目录。",
    "  }",
    "};",
    "writeTick();",
    "setInterval(writeTick, 10);",
  ].join("\n");
}

function mainLauncherSource(childSource: string, readyFile: string): string {
  return [
    'import { spawn } from "node:child_process";',
    'import { existsSync } from "node:fs";',
    `const childSource = ${JSON.stringify(childSource)};`,
    `const readyFile = ${JSON.stringify(readyFile)};`,
    'spawn(process.execPath, ["--input-type=module", "-e", childSource], { stdio: "ignore" });',
    "const wait = () => {",
    "  if (existsSync(readyFile)) process.exit(0);",
    "  setTimeout(wait, 10);",
    "};",
    "wait();",
  ].join("\n");
}

function wrapSyntheticSuite(work: Workspace, name: string, child: ChildProcess, pid: number): Suite {
  let output = "";
  let code: number | null | undefined;
  const collect = (chunk: Buffer): void => {
    output += chunk.toString("utf8");
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  const exited = new Promise<number | null>((done, fail) => {
    child.once("error", fail);
    child.once("close", (exitCode) => {
      code = exitCode;
      done(exitCode);
    });
  });
  return { name, pid, exited, exitCode: () => code, output: () => work.scrub(output) };
}

afterEach(async () => {
  for (const pgid of ownedGroupPids) {
    forceKillGroup(pgid);
  }
  const pids = [...ownedGroupPids];
  ownedGroupPids.clear();
  for (const pgid of pids) {
    await expect
      .poll(() => !isTargetAlive(-pgid), { timeout: WAIT_MS, interval: 20 })
      .toBe(true);
  }
  const ctrl = activeCtrl;
  activeCtrl = undefined;
  if (ctrl !== undefined) {
    await rm(ctrl, { recursive: true, force: true });
  }
  const work = activeWork;
  activeWork = undefined;
  if (work !== undefined && existsSync(work.root)) {
    await rm(work.root, { recursive: true, force: true });
  }
});

it("收尾时主进程已退出但子进程还在写工作区，返回时整组进程已空、目录已删、无关进程仍存活", async () => {
  const work = await createWorkspace();
  activeWork = work;
  const ctrlDir = await mkdtemp(join(tmpdir(), CTRL_PREFIX));
  activeCtrl = ctrlDir;

  const targetDir = join(work.root, "late-writer");
  const childPidFile = join(ctrlDir, "child.pid");
  const readyFile = join(ctrlDir, "ready");

  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  const bystanderPid = trackDetachedProcess(bystander);

  const childSource = lateWriterChildSource(targetDir, childPidFile, readyFile);
  const mainSource = mainLauncherSource(childSource, readyFile);
  const mainProc = spawn(process.execPath, ["--input-type=module", "-e", mainSource], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const mainPid = trackDetachedProcess(mainProc);
  const suite = wrapSyntheticSuite(work, "late", mainProc, mainPid);
  work.suites.push(suite);

  expect(await suite.exited, suite.output()).toBe(0);
  await expect
    .poll(() => existsSync(readyFile) && readPidFile(childPidFile) !== undefined, {
      timeout: WAIT_MS,
      interval: 20,
      message: "晚退子进程应已开始往工作区写入并记下自己的进程号",
    })
    .toBe(true);
  const childPid = readPidFile(childPidFile);
  expect(childPid).toBeDefined();
  if (childPid === undefined) return;
  expect(isTargetAlive(childPid), "收尾前晚退子进程应仍在运行").toBe(true);
  expect(existsSync(join(targetDir, "tick.txt")), "收尾前工作区应已有写入文件").toBe(true);
  expect(isTargetAlive(bystanderPid), "收尾前无关对照进程应在运行").toBe(true);

  await disposeWorkspace(work);

  expect(isTargetAlive(-mainPid), "收尾返回时该进程组应一个进程都不剩").toBe(false);
  expect(isTargetAlive(childPid), "收尾返回时晚退子进程应已退出").toBe(false);
  expect(existsSync(work.root), "收尾返回时工作区目录应已删干净").toBe(false);
  expect(isTargetAlive(bystanderPid), "收尾返回时无关对照进程应仍存活").toBe(true);
});
