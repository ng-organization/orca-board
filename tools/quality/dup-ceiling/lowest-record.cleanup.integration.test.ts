import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeExecutableScript } from "../../testing/fixtures/executable-script.ts";

const mocks = vi.hoisted((): { throwFromSpawn: Error | null } => ({ throwFromSpawn: null }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      if (mocks.throwFromSpawn !== null) throw mocks.throwFromSpawn;
      return actual.spawn(...args);
    },
  };
});

import { spawn as mockedSpawn } from "node:child_process";
import { readLowestRecord } from "./lowest-record.ts";

let dir: string;
const spawnedPids: number[] = [];

function listenerCounts(): Record<"SIGINT" | "SIGTERM" | "SIGHUP", number> {
  return {
    SIGINT: process.listenerCount("SIGINT"),
    SIGTERM: process.listenerCount("SIGTERM"),
    SIGHUP: process.listenerCount("SIGHUP"),
  };
}

function waitForPid(name: string): number {
  const file = join(dir, name);
  const giveUpAt = performance.now() + 4_000;
  while (!(existsSync(file) && readFileSync(file, "utf8").endsWith("\n"))) {
    if (performance.now() > giveUpAt) throw new Error(`timeout waiting for ${name}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  return Number(readFileSync(file, "utf8"));
}

async function expectGone(pid: number): Promise<void> {
  await expect.poll(() => {
    try {
      return process.kill(pid, 0);
    } catch (err: unknown) {
      if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
      throw err;
    }
  }).toBe(false);
}

beforeEach(async () => {
  mocks.throwFromSpawn = null;
  dir = await mkdtemp(join(tmpdir(), "orca-dup-cleanup-"));
});

afterEach(async () => {
  mocks.throwFromSpawn = null;
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (err: unknown) {
      if (err instanceof Error && "code" in err && err.code === "ESRCH") continue;
      throw err;
    }
  }
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it("readLowestRecord removes all signal listeners after finishing", async () => {
  await writeExecutableScript(join(dir, "git"), "#!/bin/sh\nexit 0\n");
  vi.stubEnv("PATH", [dir, process.env["PATH"] ?? ""].join(delimiter));
  const before = listenerCounts();

  const reading = await readLowestRecord({ cwd: dir, timeoutMs: 2_000 });

  expect(reading).toMatchObject({ ok: false, kind: "no-record" });
  expect(listenerCounts()).toEqual(before);
});

it("readLowestRecord removes all signal listeners when spawn throws synchronously", async () => {
  const before = listenerCounts();
  mocks.throwFromSpawn = new Error("spawn boom");

  const reading = await readLowestRecord({ cwd: dir, timeoutMs: 2_000 });

  expect(reading.ok).toBe(false);
  if (reading.ok) throw new Error("expected unreachable");
  expect(reading.kind).toBe("unreachable");
  expect(reading.reason).toContain("spawn boom");
  expect(listenerCounts()).toEqual(before);
});

it.each(["SIGTERM", "SIGHUP"] as const)("forwards %s to git process group", async (signal) => {
  await writeExecutableScript(join(dir, "git"), `#!/bin/sh\nsleep 30 &\necho $! > '${dir}/child-pid'\nwait\n`);
  vi.stubEnv("PATH", [dir, process.env["PATH"] ?? ""].join(delimiter));
  const moduleUrl = pathToFileURL(join(import.meta.dirname, "lowest-record.ts")).href;
  const script = `import(${JSON.stringify(moduleUrl)}).then((m) => m.readLowestRecord({ cwd: ".", timeoutMs: 60000 }))`;
  const command = mockedSpawn(process.execPath, ["-e", script], { cwd: dir, stdio: "ignore" });
  const exited = new Promise<NodeJS.Signals | null>((resolveExit) => {
    command.on("exit", (...[, exitSignal]) => { resolveExit(exitSignal); });
  });

  const childPid = waitForPid("child-pid");
  spawnedPids.push(childPid);
  command.kill(signal);

  expect(await exited).toBe(signal);
  await expectGone(childPid);
});
