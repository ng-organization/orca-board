import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { startFakeHerdrServer } from "../testing/fake-herdr-server.ts";
import { createHerdrClient } from "./herdr-client.ts";
import { createNoopLogger } from "./logger.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function readSpawnedPids(spawnsFile: string): number[] {
  if (!existsSync(spawnsFile)) return [];
  return readFileSync(spawnsFile, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => Number(line.trim()));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") {
      return false;
    }
    throw err;
  }
}

function isFramedHello(params: unknown): boolean {
  return typeof params === "object" && params !== null && "framed" in params && params.framed === true;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("terminates in-flight remote exec and framed channel children on close and blocks post-close spawns", async () => {
  const dir = createTempDir("orca-hc-stop-scope-");
  const spawnsFile = join(dir, "spawns.log");
  const execInflight = Promise.withResolvers<undefined>();
  const framedInflight = Promise.withResolvers<undefined>();
  const fakeHerdr = await startFakeHerdrServer({
    relay: { pidFile: spawnsFile },
    handlers: {
      "machine.exec": () => {
        execInflight.resolve(undefined);
        return new Promise<never>(() => undefined);
      },
      hello: (params) => {
        if (isFramedHello(params)) {
          framedInflight.resolve(undefined);
          return new Promise<never>(() => undefined);
        }
        return { core: { id: "local-core", name: "local-host" }, framed: false };
      },
    },
  });
  const client = createHerdrClient({
    bin: fakeHerdr.hcBin,
    reconnectInitialMs: 20,
    reconnectMaxMs: 100,
    heartbeatTimeoutMs: 10000,
    logger: createNoopLogger(),
  });

  try {
    const inflight = Promise.allSettled([
      client.execOnMachine({
        machineName: "remote1",
        argv: ["git", "status"],
        timeoutSeconds: 10,
      }),
      client.attachTerminalObserve?.({ terminal: "t1" }) ??
        Promise.reject(new Error("missing attachTerminalObserve")),
    ]);
    await Promise.all([execInflight.promise, framedInflight.promise]);

    await client.close();
    expect((await inflight).map((item) => item.status)).toEqual(["rejected", "rejected"]);

    const pidsAfterClose = readSpawnedPids(spawnsFile);
    expect(pidsAfterClose.length).toBeGreaterThanOrEqual(2);
    expect(pidsAfterClose.filter(isPidAlive)).toEqual([]);

    await expect(
      client.execOnMachine({
        machineName: "remote1",
        argv: ["git", "status"],
        timeoutSeconds: 5,
      }),
    ).rejects.toThrow();
    await expect(
      client.attachTerminalObserve?.({ terminal: "t1" }) ?? Promise.resolve(),
    ).rejects.toThrow();
    expect(readSpawnedPids(spawnsFile)).toEqual(pidsAfterClose);
  } finally {
    await client.close();
    await fakeHerdr.close();
  }
});

it("waits for an already-disconnecting framed channel child to exit before close resolves", async () => {
  const dir = createTempDir("orca-hc-framed-race-");
  const spawnsFile = join(dir, "spawns.log");
  const holdFile = join(dir, "hold-sigterm.flag");
  const trappedFile = join(dir, "sigterm-trapped.log");
  writeFileSync(holdFile, "hold\n", "utf8");
  const fakeHerdr = await startFakeHerdrServer({
    relay: { pidFile: spawnsFile, holdSigtermFile: holdFile, sigtermTrappedFile: trappedFile },
    handlers: {
      hello: (params) => {
        if (isFramedHello(params)) {
          throw Object.assign(new Error("hello rejected"), { code: -32000 });
        }
        return { core: { id: "local-core", name: "local-host" }, framed: false };
      },
    },
  });
  const client = createHerdrClient({
    bin: fakeHerdr.hcBin,
    reconnectInitialMs: 20,
    reconnectMaxMs: 100,
    heartbeatTimeoutMs: 10000,
    logger: createNoopLogger(),
  });

  try {
    await expect(
      client.attachTerminalObserve?.({ terminal: "t1" }) ?? Promise.resolve(),
    ).rejects.toThrow();
    await expect.poll(() => existsSync(trappedFile)).toBe(true);

    let closeResolved = false;
    const closing = client.close().then(() => {
      closeResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(closeResolved).toBe(false);

    rmSync(holdFile, { force: true });
    await closing;
    expect(closeResolved).toBe(true);
    expect(readSpawnedPids(spawnsFile).filter(isPidAlive)).toEqual([]);
  } finally {
    rmSync(holdFile, { force: true });
    await client.close();
    await fakeHerdr.close();
  }
});
