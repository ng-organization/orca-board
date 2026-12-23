import { join } from "node:path";
import { LOCAL_MACHINE_CODE, MachineCodeSchema } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { fakeHcExecResult } from "./herdr-exec-test-fixture.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import {
  collectDescendantProcessNodes,
  type LocalProcessProbe,
  type ProcessNodeInfo,
} from "./process-tree.ts";
import {
  PerMachineSerialQueue,
  RemoteMachineExecError,
  createRemoteFileSliceReader,
} from "./remote-file-slice-reader.ts";
import {
  createSessionLocator,
  deriveAgyPathsFromLock,
  encodeClaudeProjectDirName,
} from "./session-locator.ts";

function makeFakeHerdrClient(overrides?: Partial<HerdrClientPort>): HerdrClientPort {
  return {
    start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(), readTerminalScreen: vi.fn(),
    putTerminalFile: vi.fn(), interruptTerminal: vi.fn(), execOnMachine: vi.fn(),
    isConnected: () => true, close: vi.fn(), ...overrides,
  };
}

function makeFakeProbe(params: {
  readonly procs?: readonly ProcessNodeInfo[];
  readonly files?: Readonly<Record<string, string>>;
  readonly existing?: readonly string[];
  readonly dirs?: Readonly<Record<string, readonly string[]>>;
  readonly openFiles?: Readonly<Record<number, readonly string[]>>;
  readonly configDirs?: Readonly<Record<number, string | null>>;
  readonly readSpy?: (path: string) => void;
}): LocalProcessProbe {
  const existingSet = new Set(params.existing ?? Object.keys(params.files ?? {}));
  return {
    listProcesses: () => Promise.resolve(params.procs ?? []),
    listOpenFiles: (pid) => Promise.resolve(params.openFiles?.[pid] ?? []),
    readFileText: (path) => {
      params.readSpy?.(path);
      return Promise.resolve(params.files?.[path] ?? null);
    },
    fileExists: (path) => Promise.resolve(existingSet.has(path)),
    listDirEntries: (dir) => Promise.resolve(params.dirs?.[dir] ?? []),
    readClaudeConfigDir: (pid) => Promise.resolve(params.configDirs?.[pid] ?? null),
  };
}

it("orders descendant processes BFS shallowest-first even when foregroundPid is deep", () => {
  const procs: ProcessNodeInfo[] = [
    { pid: 100, ppid: 1, startTimeTicks: 10 },
    { pid: 200, ppid: 100, startTimeTicks: 20 },
    { pid: 300, ppid: 200, startTimeTicks: 30 },
    { pid: 201, ppid: 100, startTimeTicks: 21 },
  ];
  expect(collectDescendantProcessNodes(procs, 100, 300).map((n) => n.pid)).toEqual([
    100, 200, 201, 300,
  ]);
});

it("Claude locator strictly reads <pid>.json (never *.key), validates procStart, and falls back across projects/*", async () => {
  const readPaths: string[] = [];
  const claudeHome = "/virtual/claude";
  const jsonlFallback = join(claudeHome, "projects", "-other-cwd", "sess-cl-1.jsonl");
  const probe = makeFakeProbe({
    procs: [
      { pid: 10, ppid: 1, startTimeTicks: 100 },
      { pid: 20, ppid: 10, startTimeTicks: 200 },
      { pid: 30, ppid: 10, startTimeTicks: 300 },
    ],
    files: {
      [join(claudeHome, "sessions", "20.json")]: JSON.stringify({
        sessionId: "stale-pid-reuse",
        procStart: 999,
      }),
      [join(claudeHome, "sessions", "30.json")]: JSON.stringify({
        sessionId: "sess-cl-1",
        procStart: 300,
        cwd: "/workspace/missing-direct",
      }),
    },
    existing: [jsonlFallback],
    dirs: { [join(claudeHome, "projects")]: ["-other-cwd"] },
    readSpy: (p) => readPaths.push(p),
  });

  const locator = createSessionLocator({
    herdrClient: makeFakeHerdrClient(), remoteQueue: new PerMachineSerialQueue(),
    remoteExecTimeoutSeconds: 5, claudeHomeDir: claudeHome, localProbe: probe,
  });
  const res = await locator.locate({
    provider: "claude_code", machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineConnected: true,
    rootPid: 10, foregroundPid: 30, cwd: "/workspace/missing-direct",
  });
  expect(res).toEqual({
    kind: "located",
    session: {
      provider: "claude_code",
      sessionId: "sess-cl-1",
      filePath: jsonlFallback,
      fullFilePath: null,
      fileExists: true,
    },
  });
  expect(readPaths.every((p) => /\/\d+\.json$/u.test(p))).toBe(true);
  expect(readPaths.some((p) => p.endsWith(".key"))).toBe(false);
});

it("Claude locator returns empty during trust dialog and fileExists=false before first message", async () => {
  const claudeHome = "/virtual/claude";
  const baseTarget = {
    provider: "claude_code" as const,
    machineCode: LOCAL_MACHINE_CODE,
    hcMachineName: null,
    machineConnected: true,
    rootPid: 10,
    foregroundPid: 10,
    cwd: "/workspace/demo",
  };
  const trustLocator = createSessionLocator({
    herdrClient: makeFakeHerdrClient(),
    remoteQueue: new PerMachineSerialQueue(),
    remoteExecTimeoutSeconds: 5,
    claudeHomeDir: claudeHome,
    localProbe: makeFakeProbe({ procs: [{ pid: 10, ppid: 1, startTimeTicks: 100 }] }),
  });
  expect(await trustLocator.locate(baseTarget)).toEqual({ kind: "empty" });

  const preMsgLocator = createSessionLocator({
    herdrClient: makeFakeHerdrClient(),
    remoteQueue: new PerMachineSerialQueue(),
    remoteExecTimeoutSeconds: 5,
    claudeHomeDir: claudeHome,
    localProbe: makeFakeProbe({
      procs: [{ pid: 10, ppid: 1, startTimeTicks: 100 }],
      files: {
        [join(claudeHome, "sessions", "10.json")]: JSON.stringify({
          sessionId: "sess-fresh",
          cwd: "/workspace/demo",
        }),
      },
      existing: [],
    }),
  });
  expect(await preMsgLocator.locate(baseTarget)).toEqual({
    kind: "located",
    session: {
      provider: "claude_code",
      sessionId: "sess-fresh",
      filePath: join(claudeHome, "projects", encodeClaudeProjectDirName("/workspace/demo"), "sess-fresh.jsonl"),
      fullFilePath: null,
      fileExists: false,
    },
  });
});

it("agy locator derives dataDir 2 levels up from presence/<id>.lock (supports agy-swap) and prefers shallowest PID", async () => {
  const swapLock = "/tmp/agy-swap-42/antigravity-cli/presence/conv-parent.lock";
  const childLock = "/tmp/agy-swap-42/antigravity-cli/presence/conv-child.lock";
  expect(deriveAgyPathsFromLock(swapLock)).toEqual({
    sessionId: "conv-parent",
    filePath: "/tmp/agy-swap-42/antigravity-cli/brain/conv-parent/.system_generated/logs/transcript.jsonl",
    fullFilePath: "/tmp/agy-swap-42/antigravity-cli/brain/conv-parent/.system_generated/logs/transcript_full.jsonl",
  });

  const locator = createSessionLocator({
    herdrClient: makeFakeHerdrClient(),
    remoteQueue: new PerMachineSerialQueue(),
    remoteExecTimeoutSeconds: 5,
    localProbe: makeFakeProbe({
      procs: [
        { pid: 10, ppid: 1, startTimeTicks: 1 },
        { pid: 20, ppid: 10, startTimeTicks: 2 },
        { pid: 30, ppid: 20, startTimeTicks: 3 },
      ],
      openFiles: { 20: [swapLock], 30: [childLock] },
      existing: [],
    }),
  });
  expect(
    await locator.locate({
      provider: "agy",
      machineCode: LOCAL_MACHINE_CODE,
      hcMachineName: null,
    machineConnected: true,
      rootPid: 10,
      foregroundPid: 30,
      cwd: "/workspace/demo",
    }),
  ).toEqual({
    kind: "located",
    session: {
      provider: "agy",
      sessionId: "conv-parent",
      filePath: "/tmp/agy-swap-42/antigravity-cli/brain/conv-parent/.system_generated/logs/transcript.jsonl",
      fullFilePath: "/tmp/agy-swap-42/antigravity-cli/brain/conv-parent/.system_generated/logs/transcript_full.jsonl",
      fileExists: false,
    },
  });
});

it("returns unsupported for non-Claude/agy providers like codex", async () => {
  const locator = createSessionLocator({
    herdrClient: makeFakeHerdrClient(), remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5,
  });
  expect(
    await locator.locate({
      provider: "codex", machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineConnected: true,
      rootPid: 10, foregroundPid: 10, cwd: "/workspace/demo",
    }),
  ).toEqual({ kind: "unsupported" });
});

it("PerMachineSerialQueue enforces strictly 1 in-flight remote call per machine", async () => {
  const queue = new PerMachineSerialQueue();
  let inFlight = 0;
  let peakInFlight = 0;
  const order: number[] = [];

  const tasks = [1, 2, 3].map((id) =>
    queue.run("m2", async () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      order.push(id);
      await Promise.resolve();
      inFlight -= 1;
      return id;
    }),
  );
  expect(await Promise.all(tasks)).toEqual([1, 2, 3]);
  expect(peakInFlight).toBe(1);
  expect(order).toEqual([1, 2, 3]);
});

it("remote file slice reader handles >64 MiB files by byte offset, MISSING, and exec errors", async () => {
  const largeSize = 120 * 1024 * 1024;
  const offset = 119 * 1024 * 1024;
  const payload = Buffer.from(`OK 1:99 ${String(largeSize)} 1700000000000 ${String(offset)}\n{"line":"tail"}\n`);
  const execMock = vi
    .fn()
    .mockResolvedValueOnce(fakeHcExecResult({ stdout: payload }))
    .mockResolvedValueOnce(fakeHcExecResult({ stdout: "MISSING\n" }))
    .mockResolvedValueOnce(fakeHcExecResult({ code: 1, stderr: "unreachable" }));

  const reader = createRemoteFileSliceReader({
    herdrClient: makeFakeHerdrClient({ execOnMachine: execMock }),
    machineName: "remote-box",
    machineCode: MachineCodeSchema.parse("m2"),
    timeoutSeconds: 10,
    queue: new PerMachineSerialQueue(),
  });

  const slice = await reader.readRange("/remote/huge.jsonl", offset, 4096);
  expect(slice.exists).toBe(true);
  expect(slice.sizeBytes).toBe(largeSize);
  expect(slice.offsetBytes).toBe(offset);
  expect(slice.bytes.toString("utf8")).toBe(`{"line":"tail"}\n`);
  expect((await reader.statFile("/remote/none.jsonl")).exists).toBe(false);
  await expect(reader.statFile("/remote/err.jsonl")).rejects.toBeInstanceOf(RemoteMachineExecError);
});

it("locates Claude via process CLAUDE_CONFIG_DIR with shared projects fallback, corrupt JSON fallback, and running signal", async () => {
  const claudeHome = "/virtual/claude";
  const cswapDir = "/virtual/cswap-a";
  const sharedJsonl = join(claudeHome, "projects", encodeClaudeProjectDirName("/repo/demo"), "sess-cswap.jsonl");
  const baseTarget = {
    provider: "claude_code" as const, machineCode: LOCAL_MACHINE_CODE, hcMachineName: null,
    machineConnected: true, rootPid: 50, foregroundPid: 50, cwd: "/repo/demo",
  };
  const cswapLocator = createSessionLocator({
    herdrClient: makeFakeHerdrClient(), remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5, claudeHomeDir: claudeHome,
    localProbe: makeFakeProbe({
      procs: [{ pid: 50, ppid: 1, startTimeTicks: 500, comm: "claude" }],
      configDirs: { 50: cswapDir },
      files: { [join(cswapDir, "sessions", "50.json")]: JSON.stringify({ sessionId: "sess-cswap", procStart: 500, cwd: "/repo/demo" }) },
      existing: [sharedJsonl],
    }),
  });
  expect(await cswapLocator.locate(baseTarget)).toMatchObject({ kind: "located", session: { sessionId: "sess-cswap", filePath: sharedJsonl, fileExists: true } });

  const corruptFallback = createSessionLocator({
    herdrClient: makeFakeHerdrClient(), remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5, claudeHomeDir: claudeHome,
    localProbe: makeFakeProbe({
      procs: [{ pid: 50, ppid: 1, startTimeTicks: 500, comm: "claude" }],
      configDirs: { 50: cswapDir },
      files: {
        [join(cswapDir, "sessions", "50.json")]: "{corrupt",
        [join(claudeHome, "sessions", "50.json")]: JSON.stringify({ sessionId: "sess-default", procStart: 500 }),
      },
      existing: [],
    }),
  });
  expect(await corruptFallback.locate(baseTarget)).toMatchObject({ kind: "located", session: { sessionId: "sess-default", fileExists: false } });
  expect((await corruptFallback.locateWithMeta?.(baseTarget))?.result).toMatchObject({ kind: "located", reason: "transcript_missing" });

  const unregRunning = createSessionLocator({
    herdrClient: makeFakeHerdrClient(), remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5, claudeHomeDir: claudeHome,
    localProbe: makeFakeProbe({ procs: [{ pid: 50, ppid: 1, startTimeTicks: 500, comm: "claude" }], configDirs: { 50: cswapDir } }),
  });
  expect(await unregRunning.locate(baseTarget)).toEqual({ kind: "empty" });
  expect(await unregRunning.locateWithMeta?.(baseTarget)).toEqual({
    result: { kind: "empty", foregroundAlive: true, reason: "registration_in_other_dir" }, meta: null,
  });
});
