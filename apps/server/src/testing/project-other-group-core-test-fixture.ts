import { execFile } from "node:child_process";
import { z } from "zod";
import { fakeHcExecWireResult, type FakeHcExecWireResult } from "../adapters/herdr-exec-test-fixture.ts";
import {
  startFakeHerdrServer,
  type FakeHerdrMachineSpec,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./fake-herdr-server.ts";

// Fake herdr-core wrapper for "terminals outside any repo" (#434) and machine reachability (#415) tests,
// delegating transport and state tracking to startFakeHerdrServer while keeping local folder machine.exec simulation.

/** One terminal as herdr-core holds it. `address` may carry a machine prefix (`box2/t1`). */
export interface CoreTerminalSpec {
  readonly address: string;
  readonly name: string;
  readonly kind: "claude" | "shell";
  readonly cwd: string;
  readonly parent: string | null;
  /** herdr-core labels on the terminal (e.g. `group`, `role`); none when left out. */
  readonly labels?: Readonly<Record<string, string>>;
  /** Set for an AI whose process died (non-zero exit): the backend keeps it as a crashed AI. */
  readonly crashedAtMs?: number;
  /** What a live AI reports (`blocked` = waiting on the owner); `idle` when left out. */
  readonly reportedState?: "idle" | "working" | "blocked";
}

export type CoreMachineState = "connected" | "unreachable";

/**
 * Answers one `machine.exec` call in place of running the program (e.g. a remote git that times out, #1064);
 * returning `null` lets the program really run.
 */
export type CoreExecInterceptor = (argv: readonly string[], cwd: string | undefined) => FakeHcExecWireResult | null;

interface HeldMeta {
  readonly spec: CoreTerminalSpec;
  readonly index: number;
  cwd: string;
}

const CREATED_MS = Date.parse("2026-12-10T08:00:00.000Z");
const ExecParamsSchema = z.object({
  on: z.string(),
  argv: z.array(z.string()).min(1),
  cwd: z.string().optional(),
});

function rpcFailure(code: number, kind: string): Error {
  return Object.assign(new Error(kind), { code, data: { kind } });
}

function buildForeground(held: HeldMeta): { readonly pid: number; readonly name: string; readonly argv: string[]; readonly cwd: string } | null {
  if (held.spec.crashedAtMs !== undefined) return null;
  const program = held.spec.kind === "claude" ? "claude" : "bash";
  return { pid: 4_000 + held.index, name: program, argv: [program], cwd: held.cwd };
}

function toOtherGroupTerminalSpec(held: HeldMeta): FakeHerdrTerminalSpec {
  const { spec } = held;
  const createdMs = CREATED_MS + held.index * 1_000;
  const common = {
    address: spec.address,
    name: spec.name,
    parent: spec.parent,
    cwd: held.cwd,
    createdMs,
    pid: 3_000 + held.index,
    foreground: buildForeground(held),
    ...(spec.labels !== undefined ? { labels: spec.labels } : {}),
  };
  if (spec.kind === "shell") {
    return { ...common, state: "live", argv: ["bash"], turn: 0, reported: false, status: null, statusMs: null };
  }
  if (spec.crashedAtMs !== undefined) {
    return {
      ...common,
      state: "finished",
      argv: ["claude"],
      turn: 1,
      reported: true,
      status: null,
      statusMs: null,
      finishedMs: spec.crashedAtMs,
      exitCode: 1,
      reason: "exited",
    };
  }
  return {
    ...common,
    state: "live",
    argv: ["claude"],
    turn: 1,
    reported: true,
    status: { state: spec.reportedState ?? "idle", app: "claude-code" },
    statusMs: createdMs + 60_000,
  };
}

function runLocalExec(argv: readonly string[], cwd: string | undefined): Promise<unknown> {
  const [program, ...args] = argv;
  return new Promise((resolve) => {
    execFile(program ?? "false", args, { cwd, timeout: 3_000, encoding: "buffer" }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof err.code === "number" ? err.code : 127;
      resolve(fakeHcExecWireResult({ code, stdout, stderr }));
    });
  });
}

export class FakeOtherGroupCore {
  readonly port: number;
  /** How many `machine.list` / `terminal.list` answers (both carry machine states) the core has sent so far. */
  machineStatesServed = 0;
  private readonly handle: FakeHerdrServerHandle;
  private readonly held = new Map<string, HeldMeta>();
  private nextIndex = 0;
  private execInterceptor: CoreExecInterceptor | null = null;

  private constructor(handle: FakeHerdrServerHandle, initialHeld: readonly HeldMeta[]) {
    this.handle = handle;
    this.port = handle.port;
    this.nextIndex = initialHeld.length;
    for (const item of initialHeld) this.held.set(item.spec.address, item);
  }

  static async start(
    specs: readonly CoreTerminalSpec[],
    machines: Readonly<Record<string, CoreMachineState>>,
  ): Promise<FakeOtherGroupCore> {
    const initialHeld = specs.map((spec, index): HeldMeta => ({ spec, index, cwd: spec.cwd }));
    const machineSpecs = Object.entries(machines).map(
      ([name, state]): FakeHerdrMachineSpec => ({ name, id: `${name}-core-id`, session: `${name}-session`, state }),
    );
    let coreRef: FakeOtherGroupCore | null = null;
    const handle = await startFakeHerdrServer({
      coreInfo: { id: "other-group-core-id", name: "other-group-core" },
      terminals: initialHeld.map(toOtherGroupTerminalSpec),
      machines: machineSpecs,
      onMachineListServed: () => {
        if (coreRef !== null) coreRef.machineStatesServed += 1;
      },
      handlers: {
        "machine.exec": (params) => {
          if (coreRef === null) throw rpcFailure(-32000, "unavailable");
          return coreRef.execOnMachine(params);
        },
      },
    });
    const core = new FakeOtherGroupCore(handle, initialHeld);
    coreRef = core;
    return core;
  }

  /** Writes the `hc` relay the backend runs (`ORCA_HC_BIN`): stdin/stdout piped to this fake core. */
  writeRelay(dir: string): string {
    return this.handle.writeRelayIn(dir, "hc-relay");
  }

  /** A new terminal appears (subscribers get a `created` event). */
  add(spec: CoreTerminalSpec): void {
    this.handle.upsertTerminal(this.registerSpec(spec), true);
  }

  /** Puts a terminal into the core's list without telling subscribers (they see it on the next list or subscribe). */
  addQuietly(spec: CoreTerminalSpec): void {
    this.handle.upsertTerminal(this.registerSpec(spec), false);
  }

  /** The terminal's foreground process is now in `cwd` (e.g. the shell ran `cd`): subscribers get a `foreground` event. */
  moveTo(address: string, cwd: string): void {
    const meta = this.held.get(address);
    if (meta === undefined) throw new Error(`fake herdr-core has no terminal ${address}`);
    meta.cwd = cwd;
    const fg = buildForeground(meta);
    this.handle.patchTerminal(address, { cwd, foreground: fg });
    this.handle.emitEvent({ type: "foreground", terminal: address, data: fg });
  }

  /** The terminal is gone from herdr-core: subscribers get a `removed` event. */
  remove(address: string): void {
    if (!this.held.delete(address)) throw new Error(`fake herdr-core has no terminal ${address}`);
    this.handle.removeTerminal(address, true);
  }

  setMachineState(name: string, state: CoreMachineState): void {
    this.handle.setMachineState(name, state);
  }

  /** From now on every `machine.exec` on a connected machine asks `interceptor` first; `null` stops asking. */
  interceptExec(interceptor: CoreExecInterceptor | null): void {
    this.execInterceptor = interceptor;
  }

  /** Drops every client connection, as when herdr-core restarts; the backend reconnects and subscribes again. */
  dropClients(): void {
    this.handle.disconnectAll();
  }

  close(): Promise<void> {
    return this.handle.close();
  }

  private registerSpec(spec: CoreTerminalSpec): FakeHerdrTerminalSpec {
    const meta: HeldMeta = { spec, index: this.nextIndex, cwd: spec.cwd };
    this.nextIndex += 1;
    this.held.set(spec.address, meta);
    return toOtherGroupTerminalSpec(meta);
  }

  private execOnMachine(params: unknown): Promise<unknown> {
    const parsed = ExecParamsSchema.safeParse(params);
    if (!parsed.success) throw rpcFailure(-32602, "invalid_params");
    const state = this.handle.getMachineState(parsed.data.on);
    if (state === undefined) throw rpcFailure(-32000, "not_found");
    if (state !== "connected") throw rpcFailure(-32000, "unreachable");
    const answered = this.execInterceptor?.(parsed.data.argv, parsed.data.cwd) ?? null;
    if (answered !== null) return Promise.resolve(answered);
    return runLocalExec(parsed.data.argv, parsed.data.cwd);
  }
}
