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
  const execOnMachine = vi.fn<(params: RemoteExecParams) => Promise<HerdrExecResult>>()
    .mockRejectedValueOnce(new Error("hc connect closed"))
    .mockRejectedValueOnce("non-error rejection")
    .mockResolvedValueOnce(fakeHcExecResult({ stdout: `${located}\n` }));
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
  expect(execOnMachine).toHaveBeenCalledTimes(3);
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
