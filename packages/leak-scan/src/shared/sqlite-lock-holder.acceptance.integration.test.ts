// #1150 验收预写（标准 4）：写完一批给排队者让路的行为不变，认的是真的在等锁的进程。
// 起一个真的子进程走 acquireWriteLockWithHolder，停在「还没拿到锁」或「拿到锁、登记完」；
// 本进程看 yieldToPendingWriteWaiters 让不让路，不看登记文件里写了什么。
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { yieldToPendingWriteWaiters } from "./sqlite-lock-holder.ts";

const LOCK_MODULE = pathToFileURL(resolve(import.meta.dirname, "sqlite-cache-error.ts")).href;

const LOCK_USER_SCRIPT = `
import { writeSync } from "node:fs";
const [moduleUrl, dbPath, stopAt] = process.argv.slice(1);
const { acquireWriteLockWithHolder } = await import(moduleUrl);
const stay = () => {
  writeSync(1, "here\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
acquireWriteLockWithHolder(dbPath, "update", () => { if (stopAt === "waiting") stay(); });
stay();
`;

let cacheDir: string;
let dbPath: string;
let children: ChildProcess[] = [];

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "oq-yield-"));
  dbPath = join(cacheDir, "owner-quote.sqlite");
});

async function killChildren(): Promise<void> {
  const all = children;
  children = [];
  await Promise.all(
    all.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }),
  );
}

afterEach(async () => {
  await killChildren();
  rmSync(cacheDir, { recursive: true, force: true });
});

/** 起一个用锁的子进程，等它停在指定的那一步。 */
async function startLockUser(stopAt: "waiting" | "registered"): Promise<void> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", LOCK_USER_SCRIPT, LOCK_MODULE, dbPath, stopAt], {
    env: { PATH: process.env["PATH"] },
    stdio: ["ignore", "pipe", "ignore"],
  });
  children.push(child);
  const outcome = await Promise.race([
    once(child.stdout, "data").then(() => "here"),
    once(child, "exit").then(() => "exited"),
  ]);
  if (outcome !== "here") throw new Error("用锁的子进程没停到指定的那一步就退出了");
}

it("占锁登记标准 4：有别的进程真的在排队等锁时让路；它被杀掉后不再让路，留下的登记被清掉", async () => {
  await startLockUser("waiting");
  const stepsWhileWaiting = yieldToPendingWriteWaiters(dbPath);
  await killChildren();
  expect(stepsWhileWaiting).toBeGreaterThan(0);
  expect({ steps: yieldToPendingWriteWaiters(dbPath), leftovers: readdirSync(cacheDir) }).toEqual({ steps: 0, leftovers: [] });
});

it("占锁登记标准 4：别的进程已拿到锁并登记完时不让路，哪怕另有进程在排队", async () => {
  await Promise.all([startLockUser("registered"), startLockUser("waiting")]);
  expect(yieldToPendingWriteWaiters(dbPath)).toBe(0);
});
