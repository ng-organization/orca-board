import { spawn } from "node:child_process";
import { failureCode } from "./failure-code.ts";
import {
  createTrackedHerdrConnection,
  trackSpawnedChild,
  type HerdrConnection,
  type HerdrConnectionOptions,
} from "./herdr-connection.ts";
import { buildScrubbedSubprocessEnv } from "./paths.ts";

interface HerdrRawTransport {
  write(chunk: Buffer | string): void;
  close(): Promise<void>;
}

interface HerdrRawTransportCallbacks {
  readonly onStdout: (chunk: Buffer) => void;
  readonly onStderr: (bytes: number) => void;
  readonly onDisconnect: (reason: string) => void;
}

interface HerdrRawTransportOptions {
  readonly bin: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface HerdrProcessScope {
  openConnection(options: HerdrConnectionOptions): HerdrConnection;
  openDispatchConnection(options: HerdrConnectionOptions): HerdrConnection;
  openRawTransport(
    options: HerdrRawTransportOptions,
    callbacks: HerdrRawTransportCallbacks,
  ): HerdrRawTransport;
  isClosed(): boolean;
  close(): Promise<void>;
}

interface TrackedHandle {
  close(): Promise<void>;
  readonly exited: Promise<void>;
}

function openRawTransportInternal(
  options: HerdrRawTransportOptions,
  callbacks: HerdrRawTransportCallbacks,
  onExit?: () => void,
): { readonly transport: HerdrRawTransport; readonly exited: Promise<void> } {
  const child = spawn(options.bin, ["connect"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: buildScrubbedSubprocessEnv(options.env ?? process.env),
  });
  const tracked = trackSpawnedChild(child, onExit);
  child.stdout.on("data", (chunk: Buffer) => {
    callbacks.onStdout(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    callbacks.onStderr(chunk.byteLength);
  });
  child.stdin.on("error", (err) => {
    callbacks.onDisconnect(`stdin:${failureCode(err)}`);
  });
  child.on("error", (err) => {
    callbacks.onDisconnect(`spawn:${failureCode(err)}`);
  });
  child.on("close", (code, signal) => {
    callbacks.onDisconnect(`code=${String(code)} signal=${String(signal)}`);
  });
  return {
    exited: tracked.exited,
    transport: {
      write: (chunk) => {
        child.stdin.write(chunk);
      },
      close: () => tracked.terminate(),
    },
  };
}

function createClosedConnection(label: string): HerdrConnection {
  const reason = `herdr connection (${label}) blocked: process scope is closed`;
  return {
    call: () => Promise.reject(new Error(reason)),
    isClosed: () => true,
    close: () => Promise.resolve(),
  };
}

function createClosedRawTransport(
  callbacks: HerdrRawTransportCallbacks,
): HerdrRawTransport {
  queueMicrotask(() => {
    callbacks.onDisconnect("scope_closed");
  });
  return {
    write: () => undefined,
    close: () => Promise.resolve(),
  };
}

export function createHerdrProcessScope(): HerdrProcessScope {
  let closed = false;
  let closePromise: Promise<void> | null = null;
  const active = new Set<TrackedHandle>();

  const register = <T>(
    create: (onExit: () => void) => {
      readonly value: T;
      readonly handle: TrackedHandle;
    },
  ): T => {
    let entry: TrackedHandle | null = null;
    const { value, handle } = create(() => {
      if (entry !== null) active.delete(entry);
    });
    entry = handle;
    active.add(entry);
    return value;
  };

  const openScopedConnection = (
    options: HerdrConnectionOptions,
    allowDispatch: boolean,
  ): HerdrConnection => {
    if (closed) return createClosedConnection(options.label);
    return register((onExit) => {
      const { connection, exited } = createTrackedHerdrConnection(
        options,
        allowDispatch,
        onExit,
      );
      return {
        value: connection,
        handle: { close: () => connection.close(), exited },
      };
    });
  };

  return {
    openConnection: (options) => openScopedConnection(options, false),
    openDispatchConnection: (options) => openScopedConnection(options, true),
    openRawTransport: (options, callbacks) => {
      if (closed) return createClosedRawTransport(callbacks);
      return register((onExit) => {
        const opened = openRawTransportInternal(options, callbacks, onExit);
        return {
          value: opened.transport,
          handle: { close: () => opened.transport.close(), exited: opened.exited },
        };
      });
    },
    isClosed: () => closed,
    close(): Promise<void> {
      closed = true;
      closePromise ??= Promise.all(
        [...active].map((h) => Promise.all([h.close(), h.exited])),
      ).then(() => undefined);
      return closePromise;
    },
  };
}
