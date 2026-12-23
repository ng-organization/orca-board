import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import {
  createAskpassFrameDecoder,
  encodeAskpassControlFrame,
  encodeAskpassPasswordFrame,
  type AskpassCommand,
  type AskpassControlMessage,
  type AskpassErrorCode,
  type AskpassFrame,
  type AskpassFrameDecoder,
  type AskpassOutcome,
} from "@orca-board/host-runtime";
import type { ServerLogger } from "./logger.ts";

/** The connection that registered the command; it stays open for as long as the command runs. */
export interface AskpassInitiatorPeer {
  outcome(requestId: string, outcome: AskpassOutcome): void;
}

/** The connection waiting for one password. */
export interface AskpassClaimPeer {
  pending(requestId: string, expiresAt: string): void;
  /**
   * Writes the password and resolves once its bytes have left this process: true when they were
   * written, false when the connection was gone. Never rejects and never keeps a copy.
   */
  deliver(password: Buffer): Promise<boolean>;
  deny(reason: Exclude<AskpassOutcome, "approved">): void;
}

/** What the socket needs from the askpass service. `disconnected` may be called at any time, repeatedly. */
export interface AskpassSocketService {
  openSession(
    command: AskpassCommand,
    peer: AskpassInitiatorPeer,
  ):
    | { readonly ok: true; readonly sessionToken: string; readonly disconnected: () => void }
    | { readonly ok: false; readonly code: AskpassErrorCode };
  claim(
    sessionToken: string,
    prompt: string,
    peer: AskpassClaimPeer,
  ): { readonly ok: true; readonly disconnected: () => void } | { readonly ok: false; readonly code: AskpassErrorCode };
}

export interface AskpassSocketServerOptions {
  readonly socketPath: string;
  readonly service: AskpassSocketService;
  readonly logger: ServerLogger;
}

export interface AskpassSocketServer {
  close(): Promise<void>;
}

const DIRECTORY_MODE = 0o700;
const SOCKET_MODE = 0o600;
/** sun_path minus its terminating NUL. */
const MAX_SOCKET_PATH_BYTES = process.platform === "darwin" ? 103 : 107;

/** Error messages can quote what a client sent, so only the code ever reaches the log. */
function errorCodeOf(err: unknown): string {
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : "UNKNOWN";
}

function prepareSocketPath(socketPath: string): void {
  const bytes = Buffer.byteLength(socketPath, "utf8");
  if (bytes > MAX_SOCKET_PATH_BYTES) {
    throw new Error(
      `askpass socket path is ${String(bytes)} bytes, over this system's limit of ${String(MAX_SOCKET_PATH_BYTES)}: ${socketPath}`,
    );
  }
  const directory = dirname(socketPath);
  mkdirSync(directory, { recursive: true, mode: DIRECTORY_MODE });
  if (!lstatSync(directory).isDirectory()) {
    throw new Error(`askpass socket directory is not a real directory: ${directory}`);
  }
  chmodSync(directory, DIRECTORY_MODE);
  const existing = lstatSync(socketPath, { throwIfNoEntry: false });
  if (existing === undefined) return;
  if (!existing.isSocket()) {
    throw new Error(`askpass socket path exists but is not a socket, refusing to replace it: ${socketPath}`);
  }
  // The server's own lock file already rules out a second live server on this state directory.
  unlinkSync(socketPath);
}

class AskpassConnection implements AskpassInitiatorPeer, AskpassClaimPeer {
  private readonly socket: Socket;
  private readonly service: AskpassSocketService;
  private readonly logger: ServerLogger;
  private decoder: AskpassFrameDecoder | null = null;
  private onDisconnected: (() => void) | null = null;
  /** The last frame is on its way out: nothing more is read or written. */
  private finished = false;

  constructor(socket: Socket, service: AskpassSocketService, logger: ServerLogger) {
    this.socket = socket;
    this.service = service;
    this.logger = logger;
    socket.on("error", (err) => {
      logger.debug("askpass.connection_error", { errorCode: errorCodeOf(err) });
    });
    socket.on("end", () => { this.disconnected(); });
    socket.on("close", () => { this.disconnected(); });
  }

  /** Data that arrives before the decoder is ready waits in the socket. */
  async start(): Promise<void> {
    this.decoder = await createAskpassFrameDecoder();
    this.socket.on("data", (chunk: Buffer) => { this.receive(chunk); });
  }

  /** Tells the service first, so that a waiting request is settled before the connection goes. */
  destroy(): void {
    this.disconnected();
    this.socket.destroy();
  }

  outcome(requestId: string, outcome: AskpassOutcome): void {
    this.send({ v: 1, type: "outcome", requestId, outcome });
  }

  pending(requestId: string, expiresAt: string): void {
    this.send({ v: 1, type: "pending", requestId, expiresAt });
  }

  deny(reason: Exclude<AskpassOutcome, "approved">): void {
    this.finish({ v: 1, type: "denied", reason });
  }

  deliver(password: Buffer): Promise<boolean> {
    if (this.finished || !this.socket.writable) return Promise.resolve(false);
    this.finished = true;
    const frame = encodeAskpassPasswordFrame(password);
    return new Promise((resolve) => {
      // The callback also fires, with an error, when the socket is destroyed before the write is done.
      this.socket.write(frame, (err) => {
        frame.fill(0);
        this.socket.destroySoon();
        resolve(err === undefined || err === null);
      });
    });
  }

  private receive(chunk: Buffer): void {
    for (const frame of this.decoder?.push(chunk) ?? []) {
      // No client has any business sending a password here; wipe it and hang up below.
      if (frame.kind === "password") frame.password.fill(0);
      if (!this.finished) this.handle(frame);
    }
  }

  private handle(frame: AskpassFrame): void {
    if (frame.kind === "invalid") {
      this.fail(frame.code);
      return;
    }
    // One connection, one message: whoever has opened or claimed has nothing more to say.
    if (frame.kind === "control" && this.onDisconnected === null) {
      if (frame.message.type === "open") {
        this.open(frame.message);
        return;
      }
      if (frame.message.type === "claim") {
        this.claim(frame.message.sessionToken, frame.message.prompt);
        return;
      }
    }
    this.fail("BAD_MESSAGE");
  }

  private open(command: AskpassCommand): void {
    const opened = this.service.openSession(command, this);
    if (!opened.ok) {
      this.fail(opened.code);
      return;
    }
    this.onDisconnected = opened.disconnected;
    this.send({ v: 1, type: "opened", sessionToken: opened.sessionToken });
  }

  private claim(sessionToken: string, prompt: string): void {
    const claimed = this.service.claim(sessionToken, prompt, this);
    if (claimed.ok) this.onDisconnected = claimed.disconnected;
    else this.fail(claimed.code);
  }

  private fail(code: AskpassErrorCode): void {
    this.logger.warn("askpass.connection_refused", { code });
    this.finish({ v: 1, type: "error", code });
    this.disconnected();
  }

  private send(message: AskpassControlMessage): void {
    if (this.finished || !this.socket.writable) return;
    this.socket.write(encodeAskpassControlFrame(message));
  }

  private finish(message: AskpassControlMessage): void {
    if (this.finished) return;
    this.send(message);
    this.finished = true;
    this.socket.destroySoon();
  }

  private disconnected(): void {
    this.decoder?.dispose();
    const notify = this.onDisconnected;
    this.onDisconnected = null;
    notify?.();
  }
}

function listen(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/** Listens on the private socket. Closing it settles every waiting request and removes the socket file. */
export async function startAskpassSocketServer(options: AskpassSocketServerOptions): Promise<AskpassSocketServer> {
  const { socketPath, service, logger } = options;
  const connections = new Set<AskpassConnection>();
  const server = createServer((socket) => {
    const connection = new AskpassConnection(socket, service, logger);
    connections.add(connection);
    socket.once("close", () => { connections.delete(connection); });
    connection.start().catch((err: unknown) => {
      logger.error("askpass.connection_start_failed", { errorCode: errorCodeOf(err) });
      connection.destroy();
    });
  });
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= new Promise((resolve) => {
      // node:net removes the socket file it bound.
      server.close(() => { resolve(); });
      for (const connection of connections) connection.destroy();
    });
    return closing;
  };

  prepareSocketPath(socketPath);
  await listen(server, socketPath);
  server.on("error", (err) => {
    logger.error("askpass.socket_error", { errorCode: errorCodeOf(err) });
  });
  try {
    // Until this line only the 0700 directory keeps other users out.
    chmodSync(socketPath, SOCKET_MODE);
  } catch (err: unknown) {
    await close();
    throw err;
  }
  return { close };
}
