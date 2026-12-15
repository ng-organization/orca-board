import { LOCAL_MACHINE_CODE, type MachineCode } from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "../adapters/herdr-actions.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { ORCA_NAME_LABEL } from "./board-helpers.ts";

export class HerdrLabelWriterUnavailableError extends Error {
  constructor() {
    super("herdr client is unavailable");
    this.name = "HerdrLabelWriterUnavailableError";
  }
}

export type HerdrLabelWriteFailureKind =
  | "not_found"
  | "invalid_params"
  | "machine_unreachable"
  | "backend_unavailable";

export function classifyHerdrLabelWriteError(
  machineCode: MachineCode,
  err: unknown,
): HerdrLabelWriteFailureKind {
  const kind = extractHerdrRpcErrorKind(err);
  if (kind === "not_found") return "not_found";
  if (kind === "invalid_params") return "invalid_params";
  if (kind === "unavailable" || kind === "machine_unknown") {
    return "machine_unreachable";
  }
  if (err instanceof HerdrLabelWriterUnavailableError) {
    return "backend_unavailable";
  }
  return machineCode !== LOCAL_MACHINE_CODE
    ? "machine_unreachable"
    : "backend_unavailable";
}

export type LabelWriteFn = (key: string, value: string) => Promise<HerdrTerminal>;

/**
 * Serializes `orca.*` terminal label writes (`orca.name`, `orca.pinned`) per
 * terminal address, following `SeenLabelWriter` while propagating RPC failures.
 */
export class NameLabelWriter {
  private readonly herdrClient: HerdrClientPort;
  private readonly pendingByAddress = new Map<string, Promise<void>>();
  private stopping = false;

  constructor(herdrClient: HerdrClientPort) {
    this.herdrClient = herdrClient;
  }

  markStopping(): void {
    this.stopping = true;
  }

  async waitIdle(): Promise<void> {
    await Promise.allSettled([...this.pendingByAddress.values()]);
  }

  runExclusive<T>(
    hcAddress: string,
    task: (writeLabel: LabelWriteFn) => Promise<T>,
  ): Promise<T> {
    const previous = this.pendingByAddress.get(hcAddress);
    const startTask = (): Promise<T> =>
      task((key, value) => this.executeWrite(hcAddress, key, value));
    const run = previous === undefined ? startTask() : previous.then(startTask);
    const release = (): void => {
      if (this.pendingByAddress.get(hcAddress) === settled) {
        this.pendingByAddress.delete(hcAddress);
      }
    };
    const settled = run.then(release, release);
    this.pendingByAddress.set(hcAddress, settled);
    return run;
  }

  writeLabel(hcAddress: string, key: string, value: string): Promise<HerdrTerminal> {
    return this.runExclusive(hcAddress, (write) => write(key, value));
  }

  writeName(hcAddress: string, nextName: string): Promise<HerdrTerminal> {
    return this.writeLabel(hcAddress, ORCA_NAME_LABEL, nextName);
  }

  private executeWrite(
    hcAddress: string,
    key: string,
    value: string,
  ): Promise<HerdrTerminal> {
    if (
      this.stopping ||
      this.herdrClient.setTerminalLabels === undefined ||
      !this.herdrClient.isConnected()
    ) {
      return Promise.reject(new HerdrLabelWriterUnavailableError());
    }
    return this.herdrClient.setTerminalLabels({
      terminal: hcAddress,
      labels: { [key]: value },
    });
  }
}
