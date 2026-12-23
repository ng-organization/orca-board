// #1089：删守卫沙箱之前，从这个沙箱起的进程必须全部退出。
// CI 上的失败：后台被 SIGKILL 后，它刚起的假 hc 成了孤儿、还在启动，预装的安全带在 seatbelt.log 被删之后又把它建了回来，
// 于是 rmdir 沙箱根目录报 ENOTEMPTY。这里让孤儿不停地往沙箱根目录写新文件，把那几毫秒的空档变成必中。
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import { createGuardSandbox, exists } from "./owner-copy-sandbox.e2e-helper.ts";

const undo: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of undo.splice(0).reverse()) await fn();
});

/** Whether `pid` can still act: an exited orphan the system has not reaped yet (state Z) cannot, though signal 0 still finds it. */
function isRunning(pid: number): boolean {
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  if (ps.error !== undefined) throw ps.error;
  const stat = ps.stdout.trim();
  return stat !== "" && !stat.startsWith("Z");
}

/** Keeps creating new files directly under the sandbox root; gives up by itself after 10s in case nobody stops it. */
function writerSource(root: string): string {
  return [
    'const { writeFileSync } = require("node:fs");',
    "const until = Date.now() + 10000;",
    `for (let i = 0; Date.now() < until; i += 1) { try { writeFileSync(${JSON.stringify(root)} + "/late-" + i, ""); } catch {} if (i === 0) process.stdout.write(process.pid + "\\n"); }`,
  ].join("\n");
}

/** Starts a parent in the sandbox that starts the writer, then SIGKILLs the parent only; returns the orphaned writer's pid. */
async function orphanWriter(root: string, env: Readonly<Record<string, string>>, detached: boolean): Promise<number> {
  const parentSource = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(writerSource(root))}], { stdio: ["ignore", "inherit", "ignore"], detached: ${String(detached)} }); setInterval(() => {}, 1000);`;
  const parent = spawn(process.execPath, ["-e", parentSource], { env: { ...env }, stdio: ["ignore", "pipe", "ignore"] });
  const chunks: unknown[] = await once(parent.stdout, "data");
  const pid = Number(String(chunks[0]).trim());
  undo.push(() => { if (isRunning(pid)) process.kill(pid, "SIGKILL"); });
  parent.kill("SIGKILL");
  await once(parent, "exit");
  return pid;
}

it.each([
  { name: "和父进程同一个进程组", detached: false },
  { name: "自成一个进程组", detached: true },
])("#1089 父进程被杀、留下的孤儿（$name）还在往沙箱写：清理先让它退出，再把沙箱删干净", async ({ detached }) => {
  const sb = await createGuardSandbox();
  undo.push(() => rm(sb.root, { recursive: true, force: true }));
  const pid = await orphanWriter(sb.root, sb.env, detached);
  expect(isRunning(pid), "the orphan must still be running when cleanup starts").toBe(true);
  await sb.cleanup();
  expect(await exists(sb.root)).toBe(false);
  expect(isRunning(pid)).toBe(false);
});

it("#1089 清理只停从这个沙箱起的进程，别的沙箱里起的照常跑", async () => {
  const mine = await createGuardSandbox();
  undo.push(mine.cleanup);
  const other = await createGuardSandbox();
  undo.push(other.cleanup);
  const bystander = spawn(process.execPath, ["-e", "process.stdout.write('up'); setInterval(() => {}, 1000);"], { env: { ...other.env }, stdio: ["ignore", "pipe", "ignore"] });
  undo.push(() => { bystander.kill("SIGKILL"); });
  await once(bystander.stdout, "data");
  await mine.cleanup();
  expect({ exitCode: bystander.exitCode, signalCode: bystander.signalCode }).toEqual({ exitCode: null, signalCode: null });
  const exited = once(bystander, "exit");
  await other.cleanup();
  expect(await exited).toEqual([null, "SIGKILL"]);
});
