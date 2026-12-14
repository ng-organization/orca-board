import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createSeg5BrowserFixture } from "../board-seg5-test-fixture.ts";
import { createHerdrClient } from "./herdr-client.ts";
import { openHerdrConnection } from "./herdr-connection.ts";
import { createNoopLogger, type ServerLogger } from "./logger.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildIsolatedHcEnv(rootDir: string): Readonly<Record<string, string | undefined>> {
  return {
    PATH: process.env["PATH"],
    HC_SESSION: "isolated-seg5-hc-handshake-412",
    XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
    XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
}

function createRecordingLogger(): {
  readonly logger: ServerLogger;
  readonly infos: string[];
  readonly warns: string[];
} {
  const infos: string[] = [];
  const warns: string[] = [];
  const base = createNoopLogger();
  return {
    infos,
    warns,
    logger: {
      ...base,
      info: (event) => {
        infos.push(event);
      },
      warn: (event) => {
        warns.push(event);
      },
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

it("completes HerdrClient handshake immediately on seg5 fake hc without hello warnings and preserves terminal screen reads", async () => {
  const rootDir = makeTempDir("orca-seg5-hc-handshake-");
  const fixture = createSeg5BrowserFixture(rootDir);
  const { logger, infos, warns } = createRecordingLogger();
  const client = createHerdrClient({
    bin: fixture.fakeHcBin,
    env: buildIsolatedHcEnv(rootDir),
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 60_000,
    logger,
  });

  const snapshots: {
    readonly localCore?: { readonly id: string; readonly name: string };
    readonly addresses: readonly string[];
  }[] = [];
  const startedAt = performance.now();
  try {
    await client.start({
      onSnapshot: (snapshot) => {
        snapshots.push({
          ...(snapshot.localCore !== undefined ? { localCore: snapshot.localCore } : {}),
          addresses: snapshot.terminals.map((t) => t.address),
        });
      },
      onEvent: () => undefined,
    });
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(warns).toEqual([]);
    expect(infos).toContain("herdr_connected");
    expect(snapshots).toEqual([
      {
        localCore: { id: "local-core", name: "local-host" },
        addresses: ["t1", "t2", "t3"],
      },
    ]);

    const screen = await client.readTerminalScreen?.({ terminal: "t2" });
    expect(screen?.text).toBe("\u001b[33mMANUAL_AGY_PROMPT\u001b[0m\n\u202eAllow?\u202c");
  } finally {
    await client.close();
  }
});

it("accepts framed hello upgrade and rejects unsupported RPC methods immediately without 10s timeouts", async () => {
  const rootDir = makeTempDir("orca-seg5-hc-framed-");
  const fixture = createSeg5BrowserFixture(rootDir);
  const isolatedEnv = buildIsolatedHcEnv(rootDir);
  const client = createHerdrClient({
    bin: fixture.fakeHcBin,
    env: isolatedEnv,
    reconnectInitialMs: 50,
    reconnectMaxMs: 200,
    heartbeatTimeoutMs: 60_000,
    logger: createNoopLogger(),
  });
  const plainConn = openHerdrConnection({
    bin: fixture.fakeHcBin,
    label: "probe",
    env: isolatedEnv,
    logger: createNoopLogger(),
  });

  try {
    const framedStart = performance.now();
    await expect(client.attachTerminalObserve?.({ terminal: "t1" })).rejects.toThrow(/unknown method/iu);
    expect(performance.now() - framedStart).toBeLessThan(2_000);

    await expect(plainConn.call("machine.exec", {}, z.unknown(), 2_000)).rejects.toThrow(/unknown method/iu);
  } finally {
    await Promise.all([client.close(), plainConn.close()]);
  }
});
