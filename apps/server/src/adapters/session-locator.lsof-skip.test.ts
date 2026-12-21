// #1035 验收测试 第 3 条：单个进程的 lsof（列打开的文件）失败时跳过它继续找。
// agy 进程树是 根进程 → 子进程；根进程的 listOpenFiles 超时或抛错，子进程开着有效的 presence 锁文件，
// sessionLocator.locate 应定位到子进程那条会话（kind: "located"），而不是整次查找失败。
// 抛出的错误与 Node execFile 跑 lsof 超时被杀 / 异常退出时同形。
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { HerdrClientPort } from "./herdr-types.ts";
import type { LocalProcessProbe } from "./process-tree.ts";
import { PerMachineSerialQueue } from "./remote-file-slice-reader.ts";
import { createSessionLocator } from "./session-locator.ts";

const ROOT_PID = 700;
const CHILD_PID = 701;
const DATA_DIR = "/virtual/agy-data";
const SESSION_ID = "sess-agy-1035";
const LOGS_DIR = `${DATA_DIR}/brain/${SESSION_ID}/.system_generated/logs`;

type LsofFailure = "timeout" | "exit";

function lsofError(failure: LsofFailure, pid: number): Error {
  const cmd = `lsof -Fn -p ${String(pid)}`;
  return failure === "timeout"
    ? Object.assign(new Error(`Command failed: ${cmd}`), { cmd, killed: true, signal: "SIGTERM", code: null })
    : Object.assign(new Error(`Command failed: ${cmd}\nlsof: fatal error`), { cmd, killed: false, signal: null, code: 2 });
}

function makeProbe(failure: LsofFailure, listOpenFilesCalls: number[]): LocalProcessProbe {
  return {
    listProcesses: () => Promise.resolve([
      { pid: ROOT_PID, ppid: 1, startTimeTicks: null },
      { pid: CHILD_PID, ppid: ROOT_PID, startTimeTicks: null },
    ]),
    listOpenFiles: (pid) => {
      listOpenFilesCalls.push(pid);
      if (pid === ROOT_PID) return Promise.reject(lsofError(failure, pid));
      return Promise.resolve(pid === CHILD_PID ? ["/dev/null", `${DATA_DIR}/presence/${SESSION_ID}.lock`] : []);
    },
    readFileText: () => Promise.resolve(null),
    fileExists: (path) => Promise.resolve(path === `${LOGS_DIR}/transcript.jsonl`),
    listDirEntries: () => Promise.resolve([]),
  };
}

function makeHerdrClient(): HerdrClientPort {
  return { start: vi.fn(), listTerminals: vi.fn(), listMachines: vi.fn(), execOnMachine: vi.fn(), isConnected: () => true, close: vi.fn() };
}

it.each<LsofFailure>(["timeout", "exit"])("#1035 第 3 条：agy 进程树上第一个进程的 lsof 失败（%s）、第二个进程开着锁文件时，locate 跳过前者并定位成功", async (failure) => {
  const calls: number[] = [];
  const locator = createSessionLocator({
    herdrClient: makeHerdrClient(), remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5,
    claudeHomeDir: "/virtual/claude", localProbe: makeProbe(failure, calls),
  });
  const res = await locator.locate({
    provider: "agy", machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineConnected: true,
    rootPid: ROOT_PID, foregroundPid: CHILD_PID, cwd: "/workspace/agy",
  });
  expect(res).toMatchObject({
    kind: "located",
    session: {
      provider: "agy", sessionId: SESSION_ID, filePath: `${LOGS_DIR}/transcript.jsonl`,
      fullFilePath: `${LOGS_DIR}/transcript_full.jsonl`, fileExists: true,
    },
  });
  expect(calls).toContain(ROOT_PID);
  expect(calls).toContain(CHILD_PID);
});
