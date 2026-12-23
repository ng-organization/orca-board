import { once } from "node:events";
import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { dirname } from "node:path";
import {
  createAskpassFrameDecoder,
  encodeAskpassControlFrame,
  type AskpassCommand,
  type AskpassControlMessage,
  type AskpassFrame,
  type AskpassFrameDecoder,
} from "@orca-board/host-runtime";
import { extractFsErrorCode, isMissingFsErrorCode } from "../shared/fs-defaults.ts";
import { assertOwnerCopyAllowed } from "../shared/owner-copy-guard.ts";
import { AskpassError } from "./askpass-failure.ts";
import type { AskpassSession } from "./askpass-session.ts";

/** How long the backend may take to answer the first message; approval itself is timed by the backend. */
const HANDSHAKE_TIMEOUT_MS = 5_000;
const READ_BUFFER_BYTES = 4_096;

function isPrivateToCurrentUser(info: Stats): boolean {
  return info.uid === process.getuid?.() && (info.mode & 0o077) === 0;
}

async function assertPrivateSocket(socketPath: string): Promise<void> {
  const socketDir = dirname(socketPath);
  try {
    // The directory comes first: once it is private, nobody else can swap the socket behind this check.
    const dirInfo = await lstat(socketDir);
    if (!dirInfo.isDirectory() || !isPrivateToCurrentUser(dirInfo)) {
      throw new AskpassError("socket_insecure", { path: socketDir });
    }
    const socketInfo = await lstat(socketPath);
    if (!socketInfo.isSocket() || !isPrivateToCurrentUser(socketInfo)) {
      throw new AskpassError("socket_insecure", { path: socketPath });
    }
  } catch (err: unknown) {
    if (err instanceof AskpassError) throw err;
    // Anything but "missing" (such as a parent directory we may not enter) leaves the owner unverified.
    throw isMissingFsErrorCode(extractFsErrorCode(err))
      ? new AskpassError("not_running")
      : new AskpassError("socket_insecure", { path: socketDir });
  }
}

function encodeMessage(message: AskpassControlMessage): Buffer {
  try {
    return encodeAskpassControlFrame(message);
  } catch (err: unknown) {
    if (err instanceof RangeError) throw new AskpassError("command_too_long");
    throw err;
  }
}

/** Frames in arrival order; the socket callback fills it, `take` waits for the next one. */
class FrameInbox {
  readonly #decoder: AskpassFrameDecoder;
  readonly #frames: AskpassFrame[] = [];
  #waiter: ((frame: AskpassFrame | null) => void) | null = null;
  #ended = false;

  constructor(decoder: AskpassFrameDecoder) {
    this.#decoder = decoder;
  }

  push(chunk: Buffer): void {
    if (this.#ended) return;
    this.#frames.push(...this.#decoder.push(chunk));
    this.#deliver();
  }

  /** No more bytes will come: drops a half-received frame, keeps complete ones. */
  end(): void {
    this.#ended = true;
    this.#decoder.dispose();
    this.#deliver();
  }

  /** Wipes a password nobody took. */
  discard(): void {
    for (const frame of this.#frames.splice(0)) {
      if (frame.kind === "password") frame.password.fill(0);
    }
    this.end();
  }

  /** Null once the connection has ended and every frame was taken. */
  take(): Promise<AskpassFrame | null> {
    return new Promise((resolve) => {
      this.#waiter = resolve;
      this.#deliver();
    });
  }

  #deliver(): void {
    if (this.#waiter === null || (this.#frames.length === 0 && !this.#ended)) return;
    const waiter = this.#waiter;
    this.#waiter = null;
    waiter(this.#frames.shift() ?? null);
  }
}

/**
 * Reads into a buffer of our own that is wiped after every read. The default socket
 * reader leaves a full copy of the password in memory it allocated and freed itself.
 */
function openSocket(socketPath: string, inbox: FrameInbox): Socket {
  const socket = createConnection({
    path: socketPath,
    onread: {
      buffer: Buffer.from(new ArrayBuffer(READ_BUFFER_BYTES)),
      callback: (bytes, buffer) => {
        const chunk = Buffer.from(buffer.buffer, buffer.byteOffset, bytes);
        try {
          inbox.push(chunk);
        } catch (err: unknown) {
          // Thrown into the event loop it would end the process before the session directory is removed.
          socket.destroy(err instanceof Error ? err : new Error(String(err)));
        } finally {
          chunk.fill(0);
        }
        return true;
      },
    },
  });
  socket.once("close", () => { inbox.end(); });
  return socket;
}

class BackendConnection {
  readonly #socket: Socket;
  readonly #inbox: FrameInbox;

  private constructor(socket: Socket, inbox: FrameInbox) {
    this.#socket = socket;
    this.#inbox = inbox;
  }

  /** Connects, sends the first message and returns the reply along with the open connection. */
  static async start(
    socketPath: string, message: AskpassControlMessage, aborted?: AbortSignal,
  ): Promise<{ readonly connection: BackendConnection; readonly reply: AskpassFrame }> {
    assertOwnerCopyAllowed({ files: [socketPath] });
    const frame = encodeMessage(message);
    const inbox = new FrameInbox(await createAskpassFrameDecoder());
    await assertPrivateSocket(socketPath);
    aborted?.throwIfAborted();
    const socket = openSocket(socketPath, inbox);
    let connected = false;
    // Reads and the connect wait below report the failure; this only keeps a late error from being fatal.
    socket.on("error", () => { socket.destroy(); });
    aborted?.addEventListener("abort", () => { socket.destroy(new Error("interrupted")); }, { once: true });
    const timer = setTimeout(() => { socket.destroy(new Error("handshake timeout")); }, HANDSHAKE_TIMEOUT_MS);
    try {
      await once(socket, "connect");
      connected = true;
      const connection = new BackendConnection(socket, inbox);
      socket.write(frame);
      return { connection, reply: await connection.receive() };
    } catch (err: unknown) {
      socket.destroy();
      inbox.discard();
      if (connected) throw err;
      throw new AskpassError("not_running");
    } finally {
      clearTimeout(timer);
    }
  }

  /** Next frame; a refusal, a broken stream or a lost connection is thrown as an AskpassError. */
  async receive(): Promise<AskpassFrame> {
    const frame = await this.#inbox.take();
    if (frame === null) throw new AskpassError("connection_lost");
    if (frame.kind === "invalid") throw new AskpassError("backend_refused", { code: frame.code });
    if (frame.kind === "control" && frame.message.type === "error") {
      const { code } = frame.message;
      // The command this token belongs to is gone, or the backend restarted since.
      throw code === "UNKNOWN_SESSION" ? new AskpassError("cancelled") : new AskpassError("backend_refused", { code });
    }
    return frame;
  }

  close(): void {
    this.#socket.destroy();
    this.#inbox.discard();
  }
}

function unexpectedFrame(frame: AskpassFrame): AskpassError {
  if (frame.kind === "password") frame.password.fill(0);
  return new AskpassError("backend_refused", { code: "BAD_MESSAGE" });
}

export interface RegisteredCommand {
  readonly sessionToken: string;
  /** Ends the registration: the backend voids whatever is still pending. */
  readonly close: () => void;
}

/** Registers one command. The connection stays open while the command lives; aborting drops it at once. */
export async function registerAskpassCommand(
  socketPath: string, command: AskpassCommand, aborted: AbortSignal,
): Promise<RegisteredCommand> {
  const { connection, reply } = await BackendConnection.start(
    socketPath, { v: 1, type: "open", ...command }, aborted,
  );
  if (reply.kind !== "control" || reply.message.type !== "opened") {
    connection.close();
    throw unexpectedFrame(reply);
  }
  // Later outcome messages stay unread: the helper records the reason itself, closer to the source.
  return { sessionToken: reply.message.sessionToken, close: () => { connection.close(); } };
}

/** Waits for one approval. The caller owns the returned bytes and must wipe them. */
export async function claimAskpassPassword(session: AskpassSession, prompt: string): Promise<Buffer> {
  const { connection, reply } = await BackendConnection.start(
    session.socketPath, { v: 1, type: "claim", sessionToken: session.sessionToken, prompt },
  );
  try {
    if (reply.kind !== "control" || reply.message.type !== "pending") throw unexpectedFrame(reply);
    const answer = await connection.receive();
    if (answer.kind === "password") return answer.password;
    if (answer.kind === "control" && answer.message.type === "denied") {
      throw new AskpassError(answer.message.reason);
    }
    throw unexpectedFrame(answer);
  } finally {
    connection.close();
  }
}
