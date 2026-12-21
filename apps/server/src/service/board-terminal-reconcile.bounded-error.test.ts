import { expect, it, vi } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { MachineRegistry } from "./board-machine-registry.ts";
import { prepareSnapshotTerminalsBounded } from "./board-terminal-reconcile.ts";
import type { StatusClearTracker } from "./status-clear-tracker.ts";

function makeTerminal(index: number): HerdrTerminal {
  return {
    address: `t${String(index)}`,
    name: `ai-${String(index)}`,
    parent: null,
    labels: {},
    argv: ["claude"],
    cwd: `/repo/p-${String(index)}`,
    state: "live",
    created_ms: 1_700_000_000_000 + index,
    title: "",
    turn: 1,
    reported: true,
    status: { state: "working", app: "claude-code", msg: "Running" },
    status_ms: 1_700_000_000_000,
    foreground: null,
  };
}

it("prepareSnapshotTerminalsBounded stops claiming new terminals and drains active workers after an unexpected error", async () => {
  const terminals = [...Array(12).keys()].map((i) => makeTerminal(i + 1));
  const boom = new Error("unexpected resolver crash");
  const slowGate = Promise.withResolvers<boolean>();
  let slowWorkerSettled = false;
  let calls = 0;

  const tracker: StatusClearTracker = {
    isClosed: () => false,
    tryDeferEvent: () => false,
    shouldDeferSnapshot: () => false,
    cancel: () => undefined,
    close: () => undefined,
  };
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const machines = new MachineRegistry(store);
  vi.spyOn(machines, "resolveForAddress").mockImplementation((address: string) => {
    calls += 1;
    if (address === "t1") throw boom;
    return { machineCode: "m1", hcMachineName: null, machineLabel: "board-host", machineConnected: true };
  });

  const promise = prepareSnapshotTerminalsBounded({
    terminals,
    machines,
    statusClearTracker: tracker,
    terminalsByAddress: new Map(),
    logger: createNoopLogger(),
    isRecognizedAgent: () => true,
    prepareTerminal: async (terminal) => {
      if (terminal.address === "t2") {
        await slowGate.promise;
        slowWorkerSettled = true;
      }
      return { status: "unknown_machine" };
    },
  });

  let rejected = false;
  const observed = promise.catch((err: unknown) => {
    rejected = true;
    return err;
  });

  await new Promise<void>((resolve) => { setImmediate(resolve); });
  expect(rejected).toBe(false);
  expect(slowWorkerSettled).toBe(false);
  expect(calls).toBeLessThan(terminals.length);

  slowGate.resolve(true);
  expect(await observed).toBe(boom);
  expect(slowWorkerSettled).toBe(true);
  store.close();
});
