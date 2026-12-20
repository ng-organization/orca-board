import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { parseJson } from "@orca-board/contract";
import { ORCA_HC_BIN_ENV, readNonEmptyEnv } from "@orca-board/host-runtime";
import { z } from "zod";
import {
  FramedRpcMessageSchema,
  HERDR_FRAME_DATA,
  HerdrFramedParser,
  encodeHerdrFrame,
} from "./adapters/herdr-framed-protocol.ts";
import {
  HerdrEventNotificationParamsSchema,
  HerdrSizeEventDataSchema,
} from "./adapters/herdr-types.ts";
import { waitUntil } from "./terminal-screen-stream-test-fixture.ts";

const SubscribeResultSchema = z.object({ channel: z.number().int() });
const SubscriptionNotificationSchema = z.object({
  jsonrpc: z.literal("2.0").optional(),
  method: z.string(),
  params: z.unknown().optional(),
});

export interface Dimensions {
  readonly cols: number;
  readonly rows: number;
}

export interface ViewerProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  on(event: "error", listener: (err: Error) => void): unknown;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

type ViewerProcessFactory = (hcBin: string, env: Readonly<Record<string, string>>) => ViewerProcess;

const defaultSpawnViewer: ViewerProcessFactory = (hcBin, env) =>
  spawn(hcBin, ["connect"], { env: { ...env }, stdio: ["pipe", "pipe", "pipe"] });

export function resolveRealHcBin(): string | null {
  const candidate = readNonEmptyEnv(process.env, ORCA_HC_BIN_ENV) ?? "hc";
  const probe = spawnSync(candidate, ["--version"], { stdio: "ignore", timeout: 2000 });
  if (probe.error === undefined && probe.status === 0) return candidate;
  if (process.env["ORCA_REQUIRE_REAL_HC"] === "1") {
    throw new Error(`ORCA_REQUIRE_REAL_HC=1 is set, but "${candidate}" binary is not available`);
  }
  return null;
}

export function buildIsolatedHcEnv(
  runtimeDir: string,
  rootDir: string,
  session: string,
): Record<string, string> {
  const dirs = {
    XDG_STATE_HOME: join(rootDir, "xdg-state"),
    XDG_DATA_HOME: join(rootDir, "xdg-data"),
    XDG_CONFIG_HOME: join(rootDir, "xdg-config"),
    HOME: join(rootDir, "home"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    PATH: process.env["PATH"] ?? "",
    XDG_RUNTIME_DIR: runtimeDir,
    HC_SESSION: session,
    ...dirs,
  };
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function parseSubscriptionSizeEvent(line: string, targetAddress: string): Dimensions | null {
  const notification = parseJson(line, SubscriptionNotificationSchema);
  if (notification.method !== "event") return null;
  const event = HerdrEventNotificationParamsSchema.parse(notification.params);
  if (event.type !== "size" || event.terminal !== targetAddress) return null;
  return HerdrSizeEventDataSchema.parse(event.data);
}

interface PendingRpcCall {
  readonly resolve: (result: unknown) => void;
  readonly reject: (err: Error) => void;
}

export class RealHcDesktopViewer {
  private readonly address: string;
  private readonly child: ViewerProcess;
  private readonly parser: HerdrFramedParser;
  private readonly pending = new Map<number, PendingRpcCall>();
  private readonly listeners = new Set<() => void>();
  private helloDone = false;
  private closing = false;
  private nextId = 1;
  private subChannel: number | null = null;
  private fatalError: Error | null = null;
  latestSize: Dimensions | null = null;

  constructor(
    hcBin: string,
    env: Readonly<Record<string, string>>,
    address: string,
    spawnProcess: ViewerProcessFactory = defaultSpawnViewer,
  ) {
    this.address = address;
    this.child = spawnProcess(hcBin, env);
    this.parser = new HerdrFramedParser({
      onHelloLine: () => { this.helloDone = true; this.notify(); },
      onFrame: (frame) => { this.onFrame(frame.channel, frame.kind, frame.payload); },
      onProtocolError: (reason) => {
        this.recordFatalError(new Error(`real hc framed protocol error: ${reason}`));
      },
    });
    this.child.stdout.on("data", (chunk: Buffer) => {
      try {
        this.parser.push(chunk);
      } catch (err: unknown) {
        this.recordFatalError(err);
      }
    });
    this.child.stdin.on("error", (err) => {
      if (!this.closing) this.recordFatalError(err);
    });
    this.child.on("error", (err) => { this.recordFatalError(err); });
    this.child.once("close", (code, signal) => {
      if (!this.closing) {
        this.recordFatalError(
          new Error(`real hc connect exited unexpectedly (code=${String(code)}, signal=${String(signal)})`),
        );
      }
    });
    this.child.stdin.write('{"jsonrpc":"2.0","id":0,"method":"hello","params":{"framed":true}}\n');
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  getFatalError(): Error | null {
    return this.fatalError;
  }

  assertHealthy(): void {
    if (this.fatalError !== null) throw this.fatalError;
  }

  async attachDesktop(cols: number, rows: number): Promise<void> {
    await this.waitChecked(() => this.helloDone, 2000, "real hc hello");
    const sub = await this.call("events.subscribe", { terminal: this.address });
    this.subChannel = SubscribeResultSchema.parse(sub).channel;
    await this.call("terminal.attach", {
      terminal: this.address,
      cols,
      rows,
      observe: false,
      resize_notifications: true,
    });
    this.latestSize = await this.getSize();
    this.assertHealthy();
    this.notify();
  }

  async getSize(): Promise<Dimensions> {
    const raw = await this.call("terminal.get", { terminal: this.address });
    this.assertHealthy();
    return HerdrSizeEventDataSchema.parse(raw);
  }

  async waitForSize(expected: Dimensions, timeoutMs: number, label: string): Promise<void> {
    await this.waitChecked(
      () => this.latestSize?.cols === expected.cols && this.latestSize.rows === expected.rows,
      timeoutMs,
      `${label} (${String(expected.cols)}x${String(expected.rows)})`,
    );
  }

  async waitChecked(pred: () => boolean, timeoutMs: number, label: string): Promise<void> {
    this.assertHealthy();
    try {
      await waitUntil(this, pred, timeoutMs, label, () => this.fatalError?.message ?? null);
    } catch (err: unknown) {
      if (this.fatalError !== null) throw this.fatalError;
      throw err;
    }
    this.assertHealthy();
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    this.rejectPending(new Error("real hc desktop viewer is closed"));
    this.notify();
    this.child.stdin.end();
    this.child.kill("SIGTERM");
  }

  private call(method: string, params: Readonly<Record<string, unknown>>): Promise<unknown> {
    if (this.fatalError !== null) return Promise.reject(this.fatalError);
    if (this.closing) return Promise.reject(new Error("real hc desktop viewer is closed"));
    const id = this.nextId;
    this.nextId += 1;
    const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }), "utf8");
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(encodeHerdrFrame(0, HERDR_FRAME_DATA, payload));
    });
  }

  private onFrame(channel: number, kind: number, payload: Buffer): void {
    if (kind !== HERDR_FRAME_DATA) return;
    if (channel === 0) {
      const msg = parseJson(payload.toString("utf8"), FramedRpcMessageSchema);
      if (typeof msg.id === "number") {
        const call = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (call === undefined) return;
        if (msg.error !== undefined) {
          call.reject(new Error(`real hc RPC error (${String(msg.error.code)}): ${msg.error.message}`));
        } else {
          call.resolve(msg.result);
        }
      }
      return;
    }
    if (channel === this.subChannel) this.handleSubscriptionData(payload);
  }

  private handleSubscriptionData(payload: Buffer): void {
    for (const line of payload.toString("utf8").split("\n")) {
      if (line.trim().length === 0) continue;
      const size = parseSubscriptionSizeEvent(line, this.address);
      if (size !== null) {
        this.latestSize = size;
        this.notify();
      }
    }
  }

  private rejectPending(err: Error): void {
    for (const [id, call] of this.pending.entries()) {
      this.pending.delete(id);
      call.reject(err);
    }
  }

  private recordFatalError(err: unknown): void {
    if (this.fatalError !== null) return;
    const normalized = toError(err);
    this.fatalError = normalized;
    this.rejectPending(normalized);
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
