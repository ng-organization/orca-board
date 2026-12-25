// 并发夹具收尾 disposeWorkspace（#1570）：先停掉自己起的进程、等它们都退了，再删工作目录。
// 只看外部行为（进程号、进程组、目录是否存在），不看夹具内部怎么实现。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  addNestedProbe,
  addProbes,
  createWorkspace,
  disposeWorkspace,
  startSuite,
  type Suite,
  type Workspace,
} from "./test-concurrency.acceptance.e2e-helper.ts";

const WAIT_MS = 5_000;
const CTRL_PREFIX = "orca-1570-ctrl-";

let activeWork: Workspace | undefined;
/** 嵌套用例里的里层工作区。 */
let activeInner: Workspace | undefined;
let activeCtrl: string | undefined;
const ownedGroupPids = new Set<number>();
/** 小测试里起的、不在本测试进程直接手里的进程：收尾时按进程号停。 */
const ownedPids = new Set<number>();

function errorCode(err: unknown): unknown {
  return err instanceof Error && "code" in err ? err.code : undefined;
}

// macOS 上，一组里只剩退了还没被收走的进程时，对这一组发信号报 EPERM：当它还在，收走以后才算没了。
function isTargetAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = errorCode(err);
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw err;
  }
}

function forceKillGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch (err: unknown) {
    const code = errorCode(err);
    if (code !== "ESRCH" && code !== "EPERM") throw err;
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
  for (const pid of ownedPids) {
    if (isTargetAlive(pid)) process.kill(pid, "SIGKILL");
  }
  ownedPids.clear();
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
  const inner = activeInner;
  activeInner = undefined;
  if (inner !== undefined && existsSync(inner.root)) {
    await rm(inner.root, { recursive: true, force: true });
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

/** 一直往 targetDir 里写、到点自己退的进程。 */
function lingeringWriterSource(targetDir: string): string {
  return [
    'const fs = require("node:fs");',
    `const dir = ${JSON.stringify(targetDir)};`,
    "setInterval(() => { try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(dir + '/tick', 'x'); } catch {} }, 5);",
    "setTimeout(() => process.exit(0), 15_000);",
  ].join("\n");
}

/** 经 pnpm test 起的那条小测试：留下一个还在写的子进程就结束。 */
function leavingProbeSource(writerSource: string, pidFile: string, tickFile: string): string {
  return `import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { it } from "vitest";
it("probe-1067-late-1", async () => {
  const child = spawn(process.execPath, ["-e", ${JSON.stringify(writerSource)}], { stdio: "ignore" });
  child.unref();
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  while (!existsSync(${JSON.stringify(tickFile)})) await new Promise((done) => setTimeout(done, 10));
});
`;
}

it("真起一套（pnpm test）：那套退了、里面起的子进程还在写工作区，收尾要把它停掉再删目录", async () => {
  const work = await createWorkspace();
  activeWork = work;
  await addProbes(work, "late", 1, { kind: "none" });
  const targetDir = join(work.root, "late-writer");
  const pidFile = join(work.signals, "late-writer.pid");
  await writeFile(
    join(work.root, "tools", "probe-1067-late-1.test.ts"),
    leavingProbeSource(lingeringWriterSource(targetDir), pidFile, join(targetDir, "tick")),
    "utf8",
  );

  const suite = startSuite(work, "late", work.localEnv);
  ownedGroupPids.add(suite.pid);
  expect(await suite.exited, suite.output()).toBe(0);
  const writerPid = readPidFile(pidFile);
  if (writerPid === undefined) throw new Error("小测试没记下子进程号");
  ownedPids.add(writerPid);
  expect(isTargetAlive(writerPid), "收尾前晚退子进程应仍在运行").toBe(true);

  const outcome = await disposeWorkspace(work).then(
    () => "收尾成功",
    (err: unknown) => String(err),
  );

  expect(isTargetAlive(writerPid), `收尾返回时晚退子进程应已退出（收尾结果：${outcome}）`).toBe(false);
  expect(outcome).toBe("收尾成功");
  expect(existsSync(work.root), "收尾返回时工作区目录应已删干净").toBe(false);
});

it("嵌套：里层那套起的子进程还在往外层工作区写，收外层时也要停掉再删目录", async () => {
  const inner = await createWorkspace();
  activeInner = inner;
  const work = await createWorkspace();
  activeWork = work;
  await addNestedProbe(work, "outer", inner, "inner");
  // 里层继承外层的环境，它的临时目录和缓存目录都落在外层工作区里，所以晚退进程往外层写。
  const targetDir = join(work.root, "late-writer");
  const pidFile = join(work.signals, "late-writer.pid");
  await writeFile(
    join(inner.root, "tools", "probe-1067-inner-1.test.ts"),
    leavingProbeSource(lingeringWriterSource(targetDir), pidFile, join(targetDir, "tick")),
    "utf8",
  );

  const suite = startSuite(work, "outer", work.localEnv);
  ownedGroupPids.add(suite.pid);
  expect(await suite.exited, suite.output()).toBe(0);
  const writerPid = readPidFile(pidFile);
  if (writerPid === undefined) throw new Error("里层小测试没记下子进程号");
  ownedPids.add(writerPid);
  expect(isTargetAlive(writerPid), "收尾前里层的晚退子进程应仍在运行").toBe(true);

  // 跟现有嵌套用例同一个次序：先收外层，里层的账这时还没人收。
  const outcome = await disposeWorkspace(work).then(
    () => "收尾成功",
    (err: unknown) => String(err),
  );

  expect(isTargetAlive(writerPid), `收外层返回时里层的晚退子进程应已退出（收尾结果：${outcome}）`).toBe(false);
  expect(outcome).toBe("收尾成功");
  expect(existsSync(work.root), "收尾返回时外层工作区目录应已删干净").toBe(false);
});

/**
 * 起一个子进程（自成一组）以后先不收它：这期间那一组里只剩一个退了还没收走的进程。
 * 停够 holdMs 才放手；放手前记下那一刻工作区目录还在不在。
 */
function zombieHolderSource(pidFile: string, releasedFile: string, workRoot: string, holdMs: number): string {
  return [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const child = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" });',
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${String(holdMs)});`,
    `fs.writeFileSync(${JSON.stringify(releasedFile)}, fs.existsSync(${JSON.stringify(workRoot)}) ? "目录还在" : "目录没了");`,
  ].join("\n");
}

function processState(pid: number | undefined): string {
  if (pid === undefined) return "";
  return spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
}

it("组里只剩一个退了还没被收走的进程时：收尾不报错，等它没了才删目录", async () => {
  const work = await createWorkspace();
  activeWork = work;
  const ctrlDir = await mkdtemp(join(tmpdir(), CTRL_PREFIX));
  activeCtrl = ctrlDir;
  const pidFile = join(ctrlDir, "zombie.pid");
  const releasedFile = join(ctrlDir, "released");

  const holder = spawn(process.execPath, ["-e", zombieHolderSource(pidFile, releasedFile, work.root, 1_500)], {
    detached: true,
    stdio: "ignore",
  });
  trackDetachedProcess(holder);
  await expect
    .poll(() => processState(readPidFile(pidFile)).startsWith("Z"), { timeout: WAIT_MS, interval: 20 })
    .toBe(true);
  const zombiePid = readPidFile(pidFile);
  if (zombiePid === undefined) throw new Error("没记下子进程号");
  work.suites.push({ name: "zombie", pid: zombiePid, exited: Promise.resolve(0), exitCode: () => 0, output: () => "" });
  expect(existsSync(releasedFile), "收尾前那一组里应还剩着进程").toBe(false);

  const outcome = await disposeWorkspace(work).then(
    () => "收尾成功",
    (err: unknown) => String(err),
  );
  const releasedBeforeReturn = existsSync(releasedFile);

  expect(outcome).toBe("收尾成功");
  expect(releasedBeforeReturn, "组里还有进程时收尾不该返回").toBe(true);
  expect(readFileSync(releasedFile, "utf8"), "组里还有进程时不该删目录").toBe("目录还在");
  expect(existsSync(work.root), "收尾返回时工作区目录应已删干净").toBe(false);
});

it("组停不空、输出管道也一直没关时：到点报出是哪一组、目录留着，不一直等下去", async () => {
  const work = await createWorkspace();
  activeWork = work;
  const ctrlDir = await mkdtemp(join(tmpdir(), CTRL_PREFIX));
  activeCtrl = ctrlDir;
  const pidFile = join(ctrlDir, "zombie.pid");

  const holder = spawn(process.execPath, ["-e", zombieHolderSource(pidFile, join(ctrlDir, "released"), work.root, 12_000)], {
    detached: true,
    stdio: "ignore",
  });
  trackDetachedProcess(holder);
  await expect
    .poll(() => processState(readPidFile(pidFile)).startsWith("Z"), { timeout: WAIT_MS, interval: 20 })
    .toBe(true);
  const zombiePid = readPidFile(pidFile);
  if (zombiePid === undefined) throw new Error("没记下子进程号");
  // exited 一直不落定：对应输出管道一直没关。
  const neverClosed = new Promise<number | null>(() => {});
  work.suites.push({ name: "stuck", pid: zombiePid, exited: neverClosed, exitCode: () => 0, output: () => "" });

  let outcome = "收尾还没返回";
  void disposeWorkspace(work).then(
    () => {
      outcome = "收尾成功";
    },
    (err: unknown) => {
      outcome = String(err);
    },
  );

  // 要赶在默认 10 秒的收尾钩子时限之前报出来。
  await expect.poll(() => outcome, { timeout: 7_000, interval: 50 }).toContain(String(zombiePid));
  expect(existsSync(work.root), "停不空时工作区目录应留着").toBe(true);
});
