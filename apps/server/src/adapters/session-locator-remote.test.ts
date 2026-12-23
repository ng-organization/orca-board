import { MachineCodeSchema } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { SessionLocateResult, SessionLocateTarget } from "./conversation-types.ts";
import { fakeHcExecResult } from "./herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrExecResult, RemoteExecParams } from "./herdr-types.ts";
import { PerMachineSerialQueue } from "./remote-file-slice-reader.ts";
import { locateRemoteSession } from "./session-locator-remote.ts";

// #949 验收测试 第 1 条（b）：远端会话定位时 machine.exec 抛错，走 catch 分支返回 unreachable。

const REMOTE_TARGET: SessionLocateTarget = {
  provider: "claude_code", machineCode: MachineCodeSchema.parse("m2"), hcMachineName: "box-b",
  machineConnected: true, rootPid: 4242, foregroundPid: 4243, cwd: "/workspace/demo",
};

it("#949-1b 远端会话定位 machine.exec 抛错：返回 unreachable 而不是把异常抛出去，同一台机器的下一次定位照常进行", async () => {
  const located = JSON.stringify({ kind: "located", sessionId: "sess-949", filePath: "/remote/sess-949.jsonl", fullFilePath: null, fileExists: true });
  const emptyRunning = JSON.stringify({ kind: "empty", foregroundAlive: true });
  const execOnMachine = vi.fn<(params: RemoteExecParams) => Promise<HerdrExecResult>>()
    .mockRejectedValueOnce(new Error("hc connect closed"))
    .mockRejectedValueOnce("non-error rejection")
    .mockResolvedValueOnce(fakeHcExecResult({ stdout: `${located}\n` }))
    .mockResolvedValueOnce(fakeHcExecResult({ stdout: `${emptyRunning}\n` }));
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listTerminals: vi.fn(), listMachines: vi.fn(), execOnMachine, isConnected: () => true, close: vi.fn(),
  };
  const remoteQueue = new PerMachineSerialQueue();
  const locate = (): Promise<SessionLocateResult> => locateRemoteSession({ target: REMOTE_TARGET, herdrClient, remoteQueue, timeoutSeconds: 5 });

  await expect(locate()).resolves.toEqual({ kind: "unreachable" });
  await expect(locate()).resolves.toEqual({ kind: "unreachable" });
  expect(execOnMachine).toHaveBeenCalledTimes(2);
  expect(execOnMachine.mock.calls[0]?.[0]).toMatchObject({ machineName: "box-b", machineCode: "m2", timeoutSeconds: 5 });
  expect(execOnMachine.mock.calls[0]?.[0].argv.slice(0, 2)).toEqual(["python3", "-c"]);

  await expect(locate()).resolves.toEqual({
    kind: "located",
    session: { provider: "claude_code", sessionId: "sess-949", filePath: "/remote/sess-949.jsonl", fullFilePath: null, fileExists: true },
  });
  await expect(locate()).resolves.toEqual({ kind: "empty", foregroundAlive: true });
  expect(execOnMachine).toHaveBeenCalledTimes(4);
});

it("#1035 远端会话定位执行超时与全进程 lsof 失败返回 remote temporarily_unavailable，与连接断开的 unreachable 分开", async () => {
  const execOnMachine = vi.fn<(params: RemoteExecParams) => Promise<HerdrExecResult>>()
    .mockResolvedValueOnce(fakeHcExecResult({ timedOut: true, code: null }))
    .mockResolvedValueOnce(
      fakeHcExecResult({
        stdout: `${JSON.stringify({ kind: "temporarily_unavailable", reason: "remote_lsof_failed" })}\n`,
      }),
    );
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listTerminals: vi.fn(), listMachines: vi.fn(), execOnMachine, isConnected: () => true, close: vi.fn(),
  };
  const remoteQueue = new PerMachineSerialQueue();

  await expect(
    locateRemoteSession({ target: REMOTE_TARGET, herdrClient, remoteQueue, timeoutSeconds: 5 }),
  ).resolves.toEqual({
    kind: "temporarily_unavailable",
    scope: "remote",
    reason: "remote_exec_timeout",
  });

  await expect(
    locateRemoteSession({ target: { ...REMOTE_TARGET, provider: "agy" }, herdrClient, remoteQueue, timeoutSeconds: 5 }),
  ).resolves.toEqual({
    kind: "temporarily_unavailable",
    scope: "remote",
    reason: "remote_lsof_failed",
  });

  await expect(
    locateRemoteSession({
      target: { ...REMOTE_TARGET, machineConnected: false },
      herdrClient,
      remoteQueue,
      timeoutSeconds: 5,
    }),
  ).resolves.toEqual({ kind: "unreachable" });
});

it("aligns empty and located structured miss reasons across local locateWithMeta and remote locateRemoteSession", async () => {
  const { LOCAL_MACHINE_CODE } = await import("@orca-board/contract");
  const { createSessionLocator } = await import("./session-locator.ts");
  const claudeHome = "/virtual/secret-home/.claude";
  const cswapDir = "/virtual/secret-home/cswap-slot";
  const localTarget: SessionLocateTarget = {
    provider: "claude_code", machineCode: LOCAL_MACHINE_CODE, hcMachineName: null,
    machineConnected: true, rootPid: 80, foregroundPid: 80, cwd: "/repo/demo",
  };
  const remoteQueue = new PerMachineSerialQueue();
  const makeLocal = (params: {
    readonly procs?: readonly { pid: number; ppid: number; startTimeTicks: number | null; comm?: string }[];
    readonly files?: Readonly<Record<string, string>>;
    readonly configDir?: string | null;
  }) =>
    createSessionLocator({
      herdrClient: { start: vi.fn(), listTerminals: vi.fn(), listMachines: vi.fn(), execOnMachine: vi.fn(), isConnected: () => true, close: vi.fn() },
      remoteQueue, remoteExecTimeoutSeconds: 5, claudeHomeDir: claudeHome,
      localProbe: {
        listProcesses: () => Promise.resolve(params.procs ?? [{ pid: 80, ppid: 1, startTimeTicks: 800, comm: "claude" }]),
        listOpenFiles: () => Promise.resolve([]), readFileText: (p) => Promise.resolve(params.files?.[p] ?? null),
        fileExists: () => Promise.resolve(false), listDirEntries: () => Promise.resolve([]),
        readClaudeConfigDir: () => Promise.resolve(params.configDir ?? null),
      },
    });
  const runRemote = (stdout: string): Promise<SessionLocateResult> =>
    locateRemoteSession({
      target: REMOTE_TARGET,
      herdrClient: { start: vi.fn(), listTerminals: vi.fn(), listMachines: vi.fn(), execOnMachine: vi.fn().mockResolvedValueOnce(fakeHcExecResult({ stdout })), isConnected: () => true, close: vi.fn() },
      remoteQueue, timeoutSeconds: 5,
    });

  const locOther = (await makeLocal({ configDir: cswapDir }).locateWithMeta?.(localTarget))?.result;
  expect(locOther).toEqual({ kind: "empty", foregroundAlive: true, reason: "registration_in_other_dir" });
  expect(await runRemote(JSON.stringify(locOther))).toEqual(locOther);

  const locCorrupt = (await makeLocal({ configDir: cswapDir, files: { [`${cswapDir}/sessions/80.json`]: "{broken" } }).locateWithMeta?.(localTarget))?.result;
  expect(locCorrupt).toEqual({ kind: "empty", foregroundAlive: true, reason: "registration_corrupt" });
  expect(await runRemote(JSON.stringify(locCorrupt))).toEqual(locCorrupt);

  const locMismatch = (await makeLocal({ files: { [`${claudeHome}/sessions/80.json`]: JSON.stringify({ sessionId: "sess-stale", procStart: 123 }) } }).locateWithMeta?.(localTarget))?.result;
  expect(locMismatch).toEqual({ kind: "empty", foregroundAlive: true, reason: "proc_start_mismatch" });
  expect(await runRemote(JSON.stringify(locMismatch))).toEqual(locMismatch);

  const locNoPid = (await makeLocal({ procs: [] }).locateWithMeta?.(localTarget))?.result;
  const locZeroPid = (await makeLocal({}).locateWithMeta?.({ ...localTarget, rootPid: null, foregroundPid: null }))?.result;
  expect(locNoPid).toEqual({ kind: "empty", reason: "missing_pid" });
  expect(locZeroPid).toEqual({ kind: "empty", reason: "missing_pid" });
  expect(await runRemote(JSON.stringify({ kind: "empty", foregroundAlive: false, reason: "missing_pid" }))).toEqual({ kind: "empty", foregroundAlive: false, reason: "missing_pid" });

  const locTranscript = (await makeLocal({ files: { [`${claudeHome}/sessions/80.json`]: JSON.stringify({ sessionId: "sess-fresh-80", procStart: 800 }) } }).locateWithMeta?.(localTarget))?.result;
  const remTranscript = await runRemote(JSON.stringify({ kind: "located", sessionId: "sess-fresh-80", filePath: "/remote/sess-fresh-80.jsonl", fullFilePath: null, fileExists: false, foregroundAlive: true, reason: "transcript_missing" }));
  expect(locTranscript).toMatchObject({ kind: "located", reason: "transcript_missing", session: { fileExists: false } });
  expect(remTranscript).toMatchObject({ kind: "located", reason: "transcript_missing", session: { fileExists: false } });
  expect(JSON.stringify([locOther, locCorrupt, locMismatch, locNoPid])).not.toContain("secret-home");
});

it("maps remote script non-zero exit, empty stdout, and invalid stdout to temporarily_unavailable with remote_script_failed", async () => {
  const { SessionLocateMissReasonSchema } = await import("@orca-board/contract");
  const remoteQueue = new PerMachineSerialQueue();
  for (const bad of [fakeHcExecResult({ code: 127, stderr: "python3: not found" }), fakeHcExecResult({ stdout: "" }), fakeHcExecResult({ stdout: "not-json" })]) {
    const failed = await locateRemoteSession({
      target: REMOTE_TARGET,
      herdrClient: { start: vi.fn(), listTerminals: vi.fn(), listMachines: vi.fn(), execOnMachine: vi.fn().mockResolvedValueOnce(bad), isConnected: () => true, close: vi.fn() },
      remoteQueue, timeoutSeconds: 5,
    });
    expect(failed).toEqual({ kind: "temporarily_unavailable", scope: "remote", reason: "remote_script_failed" });
    expect(SessionLocateMissReasonSchema.safeParse(failed.kind === "temporarily_unavailable" ? failed.reason : "").success).toBe(true);
  }
});
