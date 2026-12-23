import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { z } from "zod";
import { failureCode } from "./failure-code.ts";
import {
  HerdrDispatchDeniedError,
  HerdrRpcError,
  assertHerdrRpcMethodAllowed,
  parseIncomingLine,
  type HerdrConnection,
  type HerdrConnectionOptions,
  type HerdrNotification,
  type JsonRpcMessage,
} from "./herdr-rpc-protocol.ts";
import { buildScrubbedSubprocessEnv } from "./paths.ts";

export {
  HerdrDispatchDeniedError,
  HerdrRpcError,
  assertHerdrRpcMethodAllowed,
  type HerdrConnection,
  type HerdrConnectionOptions,
  type HerdrNotification,
};

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout | null;
}

type ChildStdio = ChildProcessByStdio<Writable, Readable, Readable>;

export interface TrackedChild {
  readonly exited: Promise<void>;
  terminate(): Promise<void>;
}

export function trackSpawnedChild(
  child: ChildStdio,
  onExit?: () => void,
): TrackedChild {
  let done = false;
  const { promise: exited, resolve: resolveExited } = Promise.withResolvers<undefined>();
  const markDone = (): void => {
    if (done) return;
    done = true;
    onExit?.();
    resolveExited(undefined);
  };
  child.once("close", markDone);
  child.once("error", () => {
    if (child.pid === undefined) markDone();
  });
  let termPromise: Promise<void> | null = null;
  const terminate = (): Promise<void> => {
    if (done || child.exitCode !== null || child.signalCode !== null) {
      markDone();
      return exited;
    }
    termPromise ??= (async (): Promise<void> => {
      const forceTimer = setTimeout(() => {
        if (!done && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, 1000);
      child.stdin.end();
      child.kill("SIGTERM");
      try {
        await exited;
      } finally {
        clearTimeout(forceTimer);
      }
    })();
    return termPromise;
  };
  return { exited, terminate };
}

class HerdrConnectionImpl implements HerdrConnection {
  private readonly options: HerdrConnectionOptions;
  private readonly allowDispatch: boolean;
  private readonly child: ChildStdio;
  private readonly tracked: TrackedChild;
  private readonly rl: ReadlineInterface;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private closed = false;
  private closeNotified = false;
  private queueTail: Promise<void> = Promise.resolve();

  constructor(options: HerdrConnectionOptions, allowDispatch: boolean, onExit?: () => void) {
    this.options = options;
    this.allowDispatch = allowDispatch;
    this.child = spawn(options.bin, options.args ?? ["connect"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildScrubbedSubprocessEnv(options.env ?? process.env),
    });
    this.tracked = trackSpawnedChild(this.child, onExit);
    this.rl = createInterface({ input: this.child.stdout });
    this.bindEvents();
  }

  getExited(): Promise<void> {
    return this.tracked.exited;
  }

  private bindEvents(): void {
    this.rl.on("line", (line) => {
      this.handleStdoutLine(line);
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.options.logger.debug("herdr_connect_stderr", { label: this.options.label, bytes: chunk.byteLength });
    });
    this.child.stdin.on("error", (err) => {
      const reason = failureCode(err);
      this.options.logger.debug("herdr_connect_stdin_error", { label: this.options.label, reason });
      this.markClosed(`stdin error (${reason})`);
    });
    this.child.on("error", (err) => {
      const reason = failureCode(err);
      this.options.logger.warn("herdr_connect_spawn_error", { label: this.options.label, reason });
      this.markClosed(`spawn error (${reason})`);
    });
    this.child.on("close", (code, signal) => {
      this.markClosed(`code=${String(code)} signal=${String(signal)}`);
    });
  }

  private handleStdoutLine(line: string): void {
    if (line.trim().length === 0) return;
    const parsed = parseIncomingLine(line);
    if (!parsed.ok) {
      this.options.logger.warn("herdr_rpc_malformed_line", { label: this.options.label, bytes: Buffer.byteLength(line) });
      return;
    }
    const msg = parsed.message;
    if (msg.id !== undefined) {
      this.handleResponse(msg);
    } else if (msg.method !== undefined) {
      this.options.onNotification?.({ method: msg.method, params: msg.params });
    }
  }

  private handleResponse(msg: JsonRpcMessage): void {
    if (typeof msg.id !== "number") return;
    const entry = this.pending.get(msg.id);
    if (entry === undefined) return;
    this.pending.delete(msg.id);
    if (entry.timer !== null) clearTimeout(entry.timer);
    if (msg.error !== undefined) {
      entry.reject(
        new HerdrRpcError(msg.error.code, msg.error.message, msg.error.data),
      );
      return;
    }
    entry.resolve(msg.result);
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private markClosed(reason: string): void {
    this.closed = true;
    this.rejectAllPending(
      `herdr connection (${this.options.label}) closed: ${reason}`,
    );
    if (!this.closeNotified) {
      this.closeNotified = true;
      this.options.onClose?.(reason);
    }
  }

  private sendSerialized<T>(
    method: string,
    params: Record<string, unknown>,
    resultSchema: z.ZodType<T>,
    timeoutMs: number | undefined,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new Error(`herdr connection (${this.options.label}) is closed`),
      );
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });

    return new Promise<T>((resolveResult, rejectResult) => {
      const timer =
        timeoutMs !== undefined
          ? setTimeout(() => {
              this.pending.delete(id);
              rejectResult(
                Object.assign(
                  new Error(`herdr RPC timeout after ${String(timeoutMs)}ms on ${this.options.label}:${method}`),
                  { code: "timeout" },
                ),
              );
            }, timeoutMs)
          : null;

      this.pending.set(id, {
        timer,
        resolve(rawResult: unknown): void {
          const parsed = resultSchema.safeParse(rawResult);
          if (!parsed.success) {
            rejectResult(
              new Error(
                `Invalid herdr RPC result for ${method}: ${parsed.error.message}`,
              ),
            );
            return;
          }
          resolveResult(parsed.data);
        },
        reject: rejectResult,
      });

      this.child.stdin.write(`${payload}\n`, (writeErr) => {
        if (writeErr === null || writeErr === undefined) {
          return;
        }
        const entry = this.pending.get(id);
        if (entry !== undefined) {
          this.pending.delete(id);
          if (entry.timer !== null) {
            clearTimeout(entry.timer);
          }
          entry.reject(writeErr);
        }
      });
    });
  }

  call<T>(
    method: string,
    params: Record<string, unknown>,
    resultSchema: z.ZodType<T>,
    timeoutMs?: number,
  ): Promise<T> {
    try {
      assertHerdrRpcMethodAllowed(method, this.allowDispatch);
    } catch (err: unknown) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    const run = (): Promise<T> =>
      this.sendSerialized(method, params, resultSchema, timeoutMs);
    const nextPromise = this.queueTail.then(run, run);
    this.queueTail = nextPromise.then(
      () => undefined,
      (err: unknown) => {
        this.options.logger.debug("herdr_rpc_call_failed", { label: this.options.label, method, reason: failureCode(err) });
      },
    );
    return nextPromise;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.rejectAllPending(
        `herdr connection (${this.options.label}) closed by caller`,
      );
    }
    this.rl.close();
    await this.tracked.terminate();
  }
}

export function createTrackedHerdrConnection(
  options: HerdrConnectionOptions,
  allowDispatch: boolean,
  onExit?: () => void,
): { readonly connection: HerdrConnection; readonly exited: Promise<void> } {
  const conn = new HerdrConnectionImpl(options, allowDispatch, onExit);
  return { connection: conn, exited: conn.getExited() };
}

export function openHerdrConnection(
  options: HerdrConnectionOptions,
): HerdrConnection {
  return new HerdrConnectionImpl(options, false);
}

export function openHerdrDispatchConnection(
  options: HerdrConnectionOptions,
): HerdrConnection {
  return new HerdrConnectionImpl(options, true);
}
