import { randomBytes } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { dirname } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

/** Stand-in for the local askpass backend: speaks the wire format over a private Unix socket. */
const FRAME_JSON = 1;
const FRAME_PASSWORD = 2;
const HEADER_BYTES = 5;
const MAX_JSON_BYTES = 256 * 1024;

const OpenSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("open"),
  program: z.enum(["sudo", "ssh-add", "ssh-keygen"]),
  argv: z.array(z.string()).min(1),
  cwd: z.string(),
  reason: z.string().min(1).max(500),
  terminalId: z.string().nullable(),
});
const ClaimSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal("claim"),
  sessionToken: z.string(),
  prompt: z.string(),
});
const ClientMessageSchema = z.discriminatedUnion("type", [OpenSchema, ClaimSchema]);

export type DeniedReason = "rejected" | "expired" | "cancelled";
export type ClaimDecision =
  | { readonly kind: "approve"; readonly password: string }
  | { readonly kind: "deny"; readonly reason: DeniedReason }
  | { readonly kind: "hold" }
  | { readonly kind: "drop" };

interface Session {
  readonly token: string;
  readonly initiator: Socket;
  readonly held: Map<string, Socket>;
}

export interface FakeAskpassBackend {
  readonly opens: Array<z.infer<typeof OpenSchema>>;
  readonly claims: Array<z.infer<typeof ClaimSchema>>;
  readonly tokens: string[];
  readonly protocolErrors: string[];
  readonly connectionCount: () => number;
  readonly openInitiatorCount: () => number;
  readonly close: () => Promise<void>;
}

function encodeFrame(type: number, body: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

function jsonFrame(message: Readonly<Record<string, unknown>>): Buffer {
  return encodeFrame(FRAME_JSON, Buffer.from(JSON.stringify({ v: 1, ...message }), "utf8"));
}

function onJsonFrames(socket: Socket, onText: (text: string) => void, onBad: (why: string) => void): void {
  let pending = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= HEADER_BYTES) {
      const size = pending.readUInt32BE(1);
      if (pending.readUInt8(0) !== FRAME_JSON || size > MAX_JSON_BYTES) {
        onBad("unexpected frame header");
        return;
      }
      if (pending.length < HEADER_BYTES + size) return;
      const body = pending.subarray(HEADER_BYTES, HEADER_BYTES + size).toString("utf8");
      pending = pending.subarray(HEADER_BYTES + size);
      onText(body);
    }
  });
}

class FakeBackendState {
  readonly opens: FakeAskpassBackend["opens"] = [];
  readonly claims: FakeAskpassBackend["claims"] = [];
  readonly tokens: string[] = [];
  readonly protocolErrors: string[] = [];
  readonly sockets = new Set<Socket>();
  readonly sessions = new Map<string, Session>();
  connections = 0;
  readonly #decide: (claimNumber: number) => ClaimDecision;

  constructor(decide: (claimNumber: number) => ClaimDecision) {
    this.#decide = decide;
  }

  accept(socket: Socket): void {
    this.connections += 1;
    this.sockets.add(socket);
    // Peers are killed on purpose in some tests; "close" always follows "error".
    socket.on("error", () => { this.sockets.delete(socket); });
    socket.once("close", () => { this.sockets.delete(socket); });
    const fail = (why: string): void => {
      this.protocolErrors.push(why);
      socket.end(jsonFrame({ type: "error", code: "BAD_MESSAGE" }));
    };
    onJsonFrames(socket, (body) => {
      try {
        const message = parseJson(body, ClientMessageSchema);
        if (message.type === "open") this.#open(socket, message);
        else this.#claim(socket, message);
      } catch (err: unknown) {
        fail(err instanceof Error ? err.message : String(err));
      }
    }, fail);
  }

  #open(socket: Socket, message: z.infer<typeof OpenSchema>): void {
    const token = randomBytes(32).toString("hex");
    const session: Session = { token, initiator: socket, held: new Map() };
    this.opens.push(message);
    this.tokens.push(token);
    this.sessions.set(token, session);
    socket.once("close", () => {
      this.sessions.delete(token);
      for (const helper of session.held.values()) {
        helper.end(jsonFrame({ type: "denied", reason: "cancelled" }));
      }
    });
    socket.write(jsonFrame({ type: "opened", sessionToken: token }));
  }

  #claim(socket: Socket, message: z.infer<typeof ClaimSchema>): void {
    this.claims.push(message);
    const session = this.sessions.get(message.sessionToken);
    if (session === undefined) {
      socket.end(jsonFrame({ type: "error", code: "UNKNOWN_SESSION" }));
      return;
    }
    const requestId = `request-${String(this.claims.length)}`;
    const decision = this.#decide(this.claims.length);
    if (decision.kind === "drop") {
      for (const peer of this.sockets) peer.destroy();
      return;
    }
    socket.write(jsonFrame({
      type: "pending", requestId, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }));
    if (decision.kind === "hold") {
      session.held.set(requestId, socket);
      return;
    }
    const outcome = decision.kind === "approve" ? "approved" : decision.reason;
    session.initiator.write(jsonFrame({ type: "outcome", requestId, outcome }));
    socket.end(decision.kind === "approve"
      ? encodeFrame(FRAME_PASSWORD, Buffer.from(decision.password, "utf8"))
      : jsonFrame({ type: "denied", reason: decision.reason }));
  }
}

export async function startFakeAskpassBackend(options: {
  readonly socketPath: string;
  readonly decide: (claimNumber: number) => ClaimDecision;
}): Promise<FakeAskpassBackend> {
  const state = new FakeBackendState(options.decide);
  await mkdir(dirname(options.socketPath), { recursive: true, mode: 0o700 });
  const server = createServer((socket) => { state.accept(socket); });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, resolve);
  });
  await chmod(options.socketPath, 0o600);
  return {
    opens: state.opens,
    claims: state.claims,
    tokens: state.tokens,
    protocolErrors: state.protocolErrors,
    connectionCount: () => state.connections,
    openInitiatorCount: () => state.sessions.size,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => { resolve(); });
        for (const socket of state.sockets) socket.destroy();
      }),
  };
}
