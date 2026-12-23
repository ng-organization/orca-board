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
    if (isMissingFsErrorCode(extractFsErrorCode(err))) throw new AskpassError("not_running");
    throw err;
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

async function* readFrames(socket: Socket, decoder: AskpassFrameDecoder): AsyncGenerator<AskpassFrame, void, undefined> {
  try {
    for await (const chunk of socket) {
      if (!Buffer.isBuffer(chunk)) throw new TypeError("askpass socket must deliver raw bytes");
      yield* decoder.push(chunk);
    }
  } finally {
    decoder.dispose();
  }
}

class BackendConnection {
  readonly #socket: Socket;
  readonly #frames: AsyncGenerator<AskpassFrame, void, undefined>;

  private constructor(socket: Socket, decoder: AskpassFrameDecoder) {
    this.#socket = socket;
    this.#frames = readFrames(socket, decoder);
  }

  /** Connects, sends the first message and returns the reply along with the open connection. */
  static async start(
    socketPath: string, message: AskpassControlMessage, aborted?: AbortSignal,
  ): Promise<{ readonly connection: BackendConnection; readonly reply: AskpassFrame }> {
    assertOwnerCopyAllowed({ files: [socketPath] });
    const frame = encodeMessage(message);
    const decoder = await createAskpassFrameDecoder();
    await assertPrivateSocket(socketPath);
    aborted?.throwIfAborted();
    const socket = createConnection(socketPath);
    let connected = false;
    // Reads and the connect wait below report the failure; this only keeps a late error from being fatal.
    socket.on("error", () => { socket.destroy(); });
    aborted?.addEventListener("abort", () => { socket.destroy(new Error("interrupted")); }, { once: true });
    const timer = setTimeout(() => { socket.destroy(new Error("handshake timeout")); }, HANDSHAKE_TIMEOUT_MS);
    try {
      await once(socket, "connect");
      connected = true;
      const connection = new BackendConnection(socket, decoder);
      socket.write(frame);
      return { connection, reply: await connection.receive() };
    } catch (err: unknown) {
      socket.destroy();
      if (connected) throw err;
      throw new AskpassError("not_running");
    } finally {
      clearTimeout(timer);
    }
  }

  /** Next frame; a refusal, a broken stream or a lost connection is thrown as an AskpassError. */
  async receive(): Promise<AskpassFrame> {
    const next = await this.#frames.next().catch(() => {
      throw new AskpassError("connection_lost");
    });
    if (next.done === true) throw new AskpassError("connection_lost");
    const frame = next.value;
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
