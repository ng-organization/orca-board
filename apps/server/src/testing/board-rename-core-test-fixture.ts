import {
  FakeHerdrLabelCore,
  startFakeHerdrServer,
  type FakeHerdrMachineSpec,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./fake-herdr-server.ts";

// Fake herdr-core wrapper for conversation-name (#459) and pin (#563) tests built on startFakeHerdrServer.

/**
 * One terminal. `address` may carry a machine prefix (`box2/t1`); `name` is herdr-core's own name. `program` is
 * what runs in it: Claude Code (the default) or a bare interactive shell, which the board lists as a plain terminal.
 */
export interface NameTerminalSpec {
  readonly address: string;
  readonly name: string | null;
  readonly cwd: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly program?: "claude" | "shell";
}

const BORN_MS = Date.parse("2026-12-10T09:00:00.000Z");

function toNameTerminalSpec(spec: NameTerminalSpec, index: number): FakeHerdrTerminalSpec {
  const shell = spec.program === "shell";
  const command = shell ? "zsh" : "claude";
  const born = BORN_MS + index * 1_000;
  return {
    address: spec.address,
    name: spec.name,
    cwd: spec.cwd,
    argv: [command],
    createdMs: born,
    pid: 7_100 + index,
    turn: shell ? 0 : 1,
    reported: !shell,
    status: shell ? null : { state: "idle", app: "claude-code" },
    statusMs: shell ? null : born + 30_000,
    foreground: { pid: 7_500 + index, name: command, argv: [command], cwd: spec.cwd },
    ...(spec.labels !== undefined ? { labels: spec.labels } : {}),
  };
}

export class FakeNameCore extends FakeHerdrLabelCore {
  private readonly failures = new Map<string, { readonly code: number; readonly kind: string }>();
  private readonly unreachableMachines = new Set<string>();

  private constructor(handle: FakeHerdrServerHandle) {
    super(handle);
  }

  /** Starts listening on a free loopback port. `machines` are remote machines, all shown as connected. */
  static async start(specs: readonly NameTerminalSpec[], machines: readonly string[]): Promise<FakeNameCore> {
    let coreRef: FakeNameCore | null = null;
    const handle = await startFakeHerdrServer({
      coreInfo: { id: "rename-core-id", name: "rename-core" },
      defaultExecExitCode: 128,
      emitLabelsOnWrite: true,
      terminals: specs.map(toNameTerminalSpec),
      machines: machines.map((name): FakeHerdrMachineSpec => ({ name, state: "connected" })),
      onLabelCall: (call) => coreRef?.checkLabelCall(call) ?? null,
    });
    const core = new FakeNameCore(handle);
    coreRef = core;
    return core;
  }

  /** Writes the relay the backend runs as `hc` (ORCA_HC_BIN) into `dir` and returns its path. */
  relayIn(dir: string): string { return this.handle.writeRelayIn(dir, "hc-name-relay"); }

  /** Simulates a terminal closing and disappearing from herdr-core: subscribers get a `removed` event. */
  removeTerminal(address: string): void { this.handle.removeTerminal(address, true); }

  /** From now on every `terminal.label` aimed at `address` answers this herdr-core error and changes nothing. */
  failLabels(address: string, code: number, kind: string): void {
    this.failures.set(address, { code, kind });
  }

  /**
   * From now on `machine.list` shows `machine` in `state`. While it is not `connected`, its terminals stay listed
   * and every `terminal.label` aimed at one of them answers herdr-core's `unavailable` error and changes nothing.
   */
  setMachineState(machine: string, state: "connected" | "unreachable"): void {
    if (state === "connected") this.unreachableMachines.delete(machine);
    else this.unreachableMachines.add(machine);
    if (this.handle.getMachineState(machine) !== undefined) {
      this.handle.setMachineState(machine, state);
    }
  }

  private checkLabelCall(
    call: { readonly terminal: string; readonly labels: Readonly<Record<string, string>> },
  ): { readonly code: number; readonly message: string; readonly data: { readonly kind: string } } | null {
    this.labelCalls.push(call);
    const failure = this.failures.get(call.terminal);
    if (failure !== undefined) {
      return { code: failure.code, message: failure.kind, data: { kind: failure.kind } };
    }
    const slash = call.terminal.indexOf("/");
    if (slash > 0 && this.unreachableMachines.has(call.terminal.slice(0, slash))) {
      return { code: -32000, message: "unavailable", data: { kind: "unavailable" } };
    }
    return null;
  }
}
