import {
  startFakeHerdrServer,
  type FakeHerdrAttachRecord,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

// Fake herdr-core wrapper for terminal screen stream & viewport resize tests (#327, #328, #624, #625, #765),
// delegating framed protocol, 256 KiB attach credit flow control, 4 MiB backlog redraw, and LIFO size restore
// to the shared FakeHerdrServer base.

const HEADLESS_SIZE = { cols: 200, rows: 120 } as const;
const BORN_BASE_MS = Date.parse("2026-12-09T08:00:00.000Z");

export interface FakeTerminalSpec {
  readonly address: string;
  readonly name: string;
  readonly cols: number;
  readonly rows: number;
}

export type FakeAttach = FakeHerdrAttachRecord;

interface ScreenTextBuffer {
  lines: string[];
  partial: string;
}

function toStreamTerminalSpec(workDir: string, spec: FakeTerminalSpec, index: number): FakeHerdrTerminalSpec {
  const pid = 4000 + index;
  return {
    address: spec.address,
    name: spec.name,
    cols: spec.cols,
    rows: spec.rows,
    cwd: workDir,
    argv: ["zsh"],
    createdMs: BORN_BASE_MS + index,
    pid,
    foreground: { pid, name: "zsh", argv: ["zsh"], cwd: workDir },
  };
}

export class FakeHerdrCore {
  readonly port: number;
  private readonly handle: FakeHerdrServerHandle;
  private readonly buffers = new Map<string, ScreenTextBuffer>();
  private readonly listeners = new Set<() => void>();

  private constructor(handle: FakeHerdrServerHandle, specs: readonly FakeTerminalSpec[]) {
    this.handle = handle;
    this.port = handle.port;
    for (const spec of specs) {
      this.buffers.set(spec.address, { lines: [], partial: "" });
    }
  }

  static async start(workDir: string, specs: readonly FakeTerminalSpec[]): Promise<FakeHerdrCore> {
    let coreRef: FakeHerdrCore | null = null;
    const handle = await startFakeHerdrServer({
      framed: true,
      stripAttachMachinePrefix: true,
      emitSizeEventOnResize: true,
      restoreSizeOnDetach: HEADLESS_SIZE,
      terminals: specs.map((spec, index) => toStreamTerminalSpec(workDir, spec, index)),
      initialAttachOutput: (terminalId) => coreRef?.redraw(terminalId) ?? null,
      backlogRedraw: (terminalId) => coreRef?.redraw(terminalId) ?? Buffer.alloc(0),
      onProtocolStep: () => { coreRef?.notify(); },
    });
    const core = new FakeHerdrCore(handle, specs);
    coreRef = core;
    return core;
  }

  get hcBin(): string {
    return this.handle.hcBin;
  }

  writeRelay(dir: string, filename?: string): string {
    return this.handle.writeRelayIn(dir, filename);
  }

  /** The terminal prints these bytes: every open attach channel gets them, under its credit. */
  write(address: string, text: string): void {
    const buf = this.mustGetBuffer(address);
    const currentRows = this.size(address).rows;
    const parts = (buf.partial + text).split("\n");
    buf.partial = parts.pop() ?? "";
    buf.lines = [...buf.lines, ...parts.map((line) => line.replace(/\r$/u, ""))].slice(-currentRows);
    this.handle.patchTerminal(address, { screen: [...buf.lines, buf.partial].join("\n") });
    this.handle.emitScreenOutput(address, text);
  }

  /** herdr-core changes the terminal size (another viewer took control): RESIZE frames and a `size` event. */
  resize(address: string, cols: number, rows: number): void {
    this.handle.resizeTerminal(address, cols, rows);
  }

  /** The terminal's program exits: CLOSE frames carry the reason, as herdr-core sends them. */
  exit(address: string, exitCode: number): void {
    this.handle.exitTerminal(address, exitCode);
  }

  /** While frozen, no DATA leaves for this terminal even if credit is available. */
  setFrozen(address: string, frozen: boolean): void {
    this.mustGetBuffer(address);
    this.handle.setTerminalFrozen(address, frozen);
  }

  size(address: string): { readonly cols: number; readonly rows: number } {
    return this.handle.readTerminalSize(address);
  }

  attaches(address: string): readonly FakeAttach[] {
    return this.handle.getAttaches(address);
  }

  /** Calls `listener` after every protocol step; returns the unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  close(): Promise<void> {
    return this.handle.close();
  }

  private mustGetBuffer(address: string): ScreenTextBuffer {
    const buf = this.buffers.get(address);
    if (buf === undefined) throw new Error(`fake herdr-core has no terminal ${address}`);
    return buf;
  }

  private redraw(address: string): Buffer {
    const buf = this.mustGetBuffer(address);
    return Buffer.from(`\x1b[H\x1b[2J${[...buf.lines, buf.partial].join("\r\n")}`, "utf8");
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
