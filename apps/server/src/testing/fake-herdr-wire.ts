import type { z } from "zod";
import {
  HerdrTerminalSchema,
  type HerdrForegroundSchema,
  type HerdrMachineState,
  type HerdrStatus,
} from "../adapters/herdr-types.ts";
import type {
  FakeHerdrMachineSpec,
  FakeHerdrServerHandle,
  FakeHerdrTerminalSpec,
  FakeTerminalPatch,
} from "./fake-herdr-protocol.ts";

type HerdrForeground = z.infer<typeof HerdrForegroundSchema>;

export interface MutableTerminal {
  readonly address: string;
  name: string | null;
  parent: string | null;
  argv: string[];
  cwd: string;
  createdMs: number;
  pid: number;
  title: string;
  screen: string;
  labels: Record<string, string>;
  state: "live" | "finished";
  finishedMs: number | null;
  exitCode: number | null;
  reason: string | null;
  cols: number;
  rows: number;
  turn: number;
  reported: boolean;
  status: HerdrStatus | null;
  statusMs: number | null;
  foreground: HerdrForeground | null | undefined;
}

interface MutableMachine {
  readonly name: string;
  readonly id: string;
  readonly session: string | null;
  state: HerdrMachineState;
}

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const BASE_CREATED_MS = Date.parse("2026-12-10T09:00:00.000Z");

function assertValidDimension(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new RangeError(`invalid terminal ${name}: ${String(value)}`);
  }
  return value;
}

export function buildTerminalFromSpec(spec: FakeHerdrTerminalSpec, index: number): MutableTerminal {
  const cols = assertValidDimension(spec.cols, "cols");
  const rows = assertValidDimension(spec.rows, "rows");
  return {
    address: spec.address, name: spec.name ?? null, parent: spec.parent ?? null,
    argv: [...(spec.argv ?? ["zsh"])], cwd: spec.cwd ?? process.cwd(),
    createdMs: spec.createdMs ?? BASE_CREATED_MS + index, pid: spec.pid ?? 10_000 + index,
    title: spec.title ?? "", screen: spec.screen ?? "", labels: { ...(spec.labels ?? {}) },
    state: spec.state ?? "live", finishedMs: spec.finishedMs ?? null, exitCode: spec.exitCode ?? null,
    reason: spec.reason ?? null, cols: cols ?? DEFAULT_COLS, rows: rows ?? DEFAULT_ROWS,
    turn: spec.turn ?? 0, reported: spec.reported ?? false, status: spec.status ?? null,
    statusMs: spec.statusMs ?? null, foreground: spec.foreground,
  };
}

function applyTerminalMetaPatch(t: MutableTerminal, patch: FakeTerminalPatch): void {
  if (patch.cols !== undefined) t.cols = assertValidDimension(patch.cols, "cols") ?? t.cols;
  if (patch.rows !== undefined) t.rows = assertValidDimension(patch.rows, "rows") ?? t.rows;
  if (patch.name !== undefined) t.name = patch.name;
  if (patch.parent !== undefined) t.parent = patch.parent;
  if (patch.argv !== undefined) t.argv = [...patch.argv];
  if (patch.cwd !== undefined) t.cwd = patch.cwd;
  if (patch.createdMs !== undefined) t.createdMs = patch.createdMs;
  if (patch.pid !== undefined) t.pid = patch.pid;
  if (patch.title !== undefined) t.title = patch.title;
}

export function applyTerminalPatch(t: MutableTerminal, patch: FakeTerminalPatch): void {
  applyTerminalMetaPatch(t, patch);
  if (patch.state !== undefined) t.state = patch.state;
  if (patch.finishedMs !== undefined) t.finishedMs = patch.finishedMs;
  if (patch.exitCode !== undefined) t.exitCode = patch.exitCode;
  if (patch.reason !== undefined) t.reason = patch.reason;
  if (patch.turn !== undefined) t.turn = patch.turn;
  if (patch.reported !== undefined) t.reported = patch.reported;
  if (patch.status !== undefined) t.status = patch.status;
  if (patch.statusMs !== undefined) t.statusMs = patch.statusMs;
  if ("foreground" in patch) t.foreground = patch.foreground;
  if (patch.screen !== undefined) t.screen = patch.screen;
  if (patch.labels !== undefined) t.labels = { ...patch.labels };
}

export function toTerminalWire(t: MutableTerminal): Record<string, unknown> {
  return {
    address: t.address, name: t.name, parent: t.parent, labels: { ...t.labels },
    argv: [...t.argv], cwd: t.cwd, state: t.state, created_ms: t.createdMs,
    finished_ms: t.finishedMs, exit_code: t.exitCode, signal: null, reason: t.reason,
    pid: t.pid, title: t.title, cols: t.cols, rows: t.rows, turn: t.turn,
    reported: t.reported, status: t.status, status_ms: t.statusMs,
    ...(t.foreground !== undefined ? { foreground: t.foreground } : {}),
  };
}

export function wireTerminalToSpec(raw: unknown, defaultScreen = ""): FakeHerdrTerminalSpec {
  const parsed = HerdrTerminalSchema.parse(raw);
  return {
    address: parsed.address, name: parsed.name ?? null, parent: parsed.parent,
    labels: parsed.labels, argv: parsed.argv, cwd: parsed.cwd, state: parsed.state,
    createdMs: parsed.created_ms, finishedMs: parsed.finished_ms ?? null,
    exitCode: parsed.exit_code ?? null, reason: parsed.reason ?? null,
    ...(parsed.pid !== undefined && parsed.pid !== null ? { pid: parsed.pid } : {}),
    title: parsed.title,
    ...(parsed.cols !== undefined ? { cols: parsed.cols } : {}),
    ...(parsed.rows !== undefined ? { rows: parsed.rows } : {}),
    turn: parsed.turn, reported: parsed.reported,
    status: parsed.status ?? null, statusMs: parsed.status_ms ?? null,
    ...(parsed.foreground !== undefined ? { foreground: parsed.foreground } : {}),
    screen: defaultScreen,
  };
}

function toMachineWire(m: MutableMachine): Record<string, unknown> {
  return {
    name: m.name, target: "ssh", id: m.id, host: `${m.name}.invalid`,
    session: m.session, version: "0.1.23", state: m.state, since_ms: null, why: null,
  };
}

export class FakeHerdrStore {
  readonly terminals = new Map<string, MutableTerminal>();
  private readonly machines = new Map<string, MutableMachine>();
  private readonly stripPrefix: boolean;
  private readonly matchByName: boolean;
  seq = 0;
  private nextTerminalNum = 1;

  constructor(opts: {
    readonly terminals?: readonly FakeHerdrTerminalSpec[] | undefined;
    readonly machines?: readonly FakeHerdrMachineSpec[] | undefined;
    readonly stripPrefix: boolean;
    readonly matchByName: boolean;
  }) {
    this.stripPrefix = opts.stripPrefix;
    this.matchByName = opts.matchByName;
    this.replaceTerminals(opts.terminals ?? []);
    for (const m of opts.machines ?? []) {
      this.machines.set(m.name, {
        name: m.name, id: m.id ?? `${m.name}-id`, session: m.session ?? null, state: m.state ?? "connected",
      });
    }
  }

  mustGetTerminal(address: string): MutableTerminal {
    const t = this.terminals.get(address);
    if (t === undefined) throw new Error(`fake herdr-core has no terminal ${address}`);
    return t;
  }

  replaceTerminals(specs: readonly FakeHerdrTerminalSpec[]): void {
    this.terminals.clear();
    for (const [index, spec] of specs.entries()) {
      this.terminals.set(spec.address, buildTerminalFromSpec(spec, index));
    }
  }

  listTerminals(): Record<string, unknown>[] {
    return [...this.terminals.values()].map(toTerminalWire);
  }

  listMachines(): Record<string, unknown>[] {
    return [...this.machines.values()].map(toMachineWire);
  }

  getMachineState(name: string): HerdrMachineState | undefined {
    return this.machines.get(name)?.state;
  }

  setMachineState(name: string, state: HerdrMachineState): void {
    const machine = this.machines.get(name);
    if (machine === undefined) throw new Error(`fake herdr-core has no machine ${name}`);
    machine.state = state;
  }

  lookup(target: unknown): MutableTerminal | undefined {
    if (typeof target !== "string") return undefined;
    const direct = this.terminals.get(target);
    if (direct !== undefined) return direct;
    if (this.stripPrefix) {
      const stripped = this.terminals.get(target.slice(target.lastIndexOf("/") + 1));
      if (stripped !== undefined) return stripped;
    }
    if (this.matchByName) {
      return [...this.terminals.values()].find((t) => t.name === target);
    }
    return undefined;
  }

  allocateRunTerminal(params: {
    readonly name?: string | null | undefined;
    readonly argv?: readonly string[] | undefined;
    readonly cwd?: string | undefined;
    readonly labels?: Readonly<Record<string, string>> | undefined;
  }): MutableTerminal {
    while (this.terminals.has(`t${String(this.nextTerminalNum)}`)) this.nextTerminalNum += 1;
    const address = `t${String(this.nextTerminalNum)}`;
    this.nextTerminalNum += 1;
    const created = buildTerminalFromSpec({
      address, name: params.name ?? null, createdMs: Date.now(), pid: 20_000 + this.nextTerminalNum,
      ...(params.argv !== undefined ? { argv: params.argv } : {}),
      ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
      ...(params.labels !== undefined ? { labels: params.labels } : {}),
    }, 0);
    this.terminals.set(address, created);
    return created;
  }

  advanceEventSeq(event: unknown): unknown {
    if (
      typeof event === "object" && event !== null && "seq" in event
      && typeof event.seq === "number" && Number.isInteger(event.seq) && event.seq >= 0
    ) {
      this.seq = Math.max(this.seq + 1, event.seq);
      return event;
    }
    this.seq += 1;
    return typeof event === "object" && event !== null ? { ...event, seq: this.seq } : event;
  }
}

export class FakeHerdrLabelCore {
  readonly labelCalls: { readonly terminal: string; readonly labels: Readonly<Record<string, string>> }[] = [];
  protected readonly handle: FakeHerdrServerHandle;

  protected constructor(handle: FakeHerdrServerHandle) {
    this.handle = handle;
  }

  labelsOf(address: string): Readonly<Record<string, string>> {
    return this.handle.readTerminalLabels(address);
  }

  setLabelsElsewhere(address: string, labels: Readonly<Record<string, string>>): void {
    this.handle.setTerminalLabels(address, labels, true);
  }

  close(): Promise<void> {
    return this.handle.close();
  }
}
