import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import type { HerdrClientPort } from "./herdr-types.ts";
import type { LocalProcessProbe, ProcessNodeInfo } from "./process-tree.ts";
import { PerMachineSerialQueue } from "./remote-file-slice-reader.ts";
import { createSessionLocator } from "./session-locator.ts";

function makeHerdrClient(): HerdrClientPort {
  return {
    start: vi.fn(),
    listMachines: vi.fn(),
    listTerminals: vi.fn(),
    execOnMachine: vi.fn(),
    isConnected: () => true,
    close: vi.fn(),
  };
}

function makeProbe(overrides: Partial<LocalProcessProbe>): LocalProcessProbe {
  return {
    listProcesses: () => Promise.resolve([]),
    listOpenFiles: () => Promise.resolve([]),
    readFileText: () => Promise.resolve(null),
    fileExists: () => Promise.resolve(false),
    listDirEntries: () => Promise.resolve([]),
    ...overrides,
  };
}

it("returns local temporarily_unavailable when listProcesses fails or every agy listOpenFiles call fails", async () => {
  const timeoutErr = Object.assign(new Error("Command failed: ps"), {
    killed: true,
    signal: "SIGTERM",
    code: null,
  });
  const psFailLocator = createSessionLocator({
    herdrClient: makeHerdrClient(),
    remoteQueue: new PerMachineSerialQueue(),
    remoteExecTimeoutSeconds: 5,
    localProbe: makeProbe({ listProcesses: () => Promise.reject(timeoutErr) }),
  });
  expect(
    await psFailLocator.locate({
      provider: "claude_code",
      machineCode: LOCAL_MACHINE_CODE,
      hcMachineName: null,
      machineConnected: true,
      rootPid: 10,
      foregroundPid: 10,
      cwd: "/workspace/demo",
    }),
  ).toMatchObject({ kind: "temporarily_unavailable", scope: "local" });

  const lsofErr = Object.assign(new Error("Command failed: lsof"), {
    killed: true,
    signal: "SIGTERM",
    code: null,
  });
  const procs: readonly ProcessNodeInfo[] = [
    { pid: 10, ppid: 1, startTimeTicks: null },
    { pid: 20, ppid: 10, startTimeTicks: null },
  ];
  const allLsofFailLocator = createSessionLocator({
    herdrClient: makeHerdrClient(),
    remoteQueue: new PerMachineSerialQueue(),
    remoteExecTimeoutSeconds: 5,
    localProbe: makeProbe({
      listProcesses: () => Promise.resolve(procs),
      listOpenFiles: () => Promise.reject(lsofErr),
    }),
  });
  expect(
    await allLsofFailLocator.locate({
      provider: "agy",
      machineCode: LOCAL_MACHINE_CODE,
      hcMachineName: null,
      machineConnected: true,
      rootPid: 10,
      foregroundPid: 20,
      cwd: "/workspace/demo",
    }),
  ).toMatchObject({ kind: "temporarily_unavailable", scope: "local" });
});

it("does not swallow ENOENT or programming errors in listProcesses/listOpenFiles", async () => {
  const enoentErr = Object.assign(new Error("spawn ps ENOENT"), { code: "ENOENT" });
  const enoentLocator = createSessionLocator({
    herdrClient: makeHerdrClient(),
    remoteQueue: new PerMachineSerialQueue(),
    remoteExecTimeoutSeconds: 5,
    localProbe: makeProbe({ listProcesses: () => Promise.reject(enoentErr) }),
  });
  await expect(
    enoentLocator.locate({
      provider: "claude_code",
      machineCode: LOCAL_MACHINE_CODE,
      hcMachineName: null,
      machineConnected: true,
      rootPid: 10,
      foregroundPid: 10,
      cwd: "/workspace/demo",
    }),
  ).rejects.toThrow("spawn ps ENOENT");

  const typeErr = new TypeError("unexpected probe bug");
  const bugLocator = createSessionLocator({
    herdrClient: makeHerdrClient(),
    remoteQueue: new PerMachineSerialQueue(),
    remoteExecTimeoutSeconds: 5,
    localProbe: makeProbe({
      listProcesses: () => Promise.resolve([{ pid: 10, ppid: 1, startTimeTicks: null }]),
      listOpenFiles: () => Promise.reject(typeErr),
    }),
  });
  await expect(
    bugLocator.locate({
      provider: "agy",
      machineCode: LOCAL_MACHINE_CODE,
      hcMachineName: null,
      machineConnected: true,
      rootPid: 10,
      foregroundPid: 10,
      cwd: "/workspace/demo",
    }),
  ).rejects.toThrow("unexpected probe bug");
});
