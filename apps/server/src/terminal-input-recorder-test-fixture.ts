import { connect, createServer, type Server, type Socket } from "node:net";
import { parseJson } from "@orca-board/contract";
import {
  FramedAttachResultSchema,
  FramedRpcMessageSchema,
  HERDR_FRAME_DATA,
  HerdrFramedParser,
  type HerdrDecodedFrame,
} from "./adapters/herdr-framed-protocol.ts";

// Records the bytes the board types into each fake terminal (#765 acceptance tests).
// A loopback proxy in front of the fake herdr-core reads both directions of every `hc connect` stream: from the
// `terminal.attach` replies it learns which attach channel belongs to which terminal, and it keeps the payload of
// every DATA frame (kind=0) the backend sends on such a channel. Bytes on a channel it never saw attached are kept
// under UNMAPPED_CHANNEL. HerdrCoreTap, placed in front of this proxy, keeps watching for typing through RPC
// (`terminal.send` / `terminal.keys` …) and for AUTOMATIC_INPUT (kind=6) frames.
export const UNMAPPED_CHANNEL = "(unmapped channel)";
const FRAMED_HELLO_RE = /"method"\s*:\s*"hello"[\s\S]*"framed"\s*:\s*true/u;

/** The terminal a `terminal.attach` reply binds its channel to, or null for any other frame. */
function attachReply(frame: HerdrDecodedFrame): { readonly channel: number; readonly address: string } | null {
  if (frame.channel !== 0 || frame.kind !== HERDR_FRAME_DATA) return null;
  const text = frame.payload.toString("utf8");
  if (!text.trimStart().startsWith("{")) return null;
  const attached = FramedAttachResultSchema.safeParse(parseJson(text, FramedRpcMessageSchema).result);
  return attached.success ? { channel: attached.data.channel, address: attached.data.terminal.address } : null;
}

export class TerminalInputRecorder {
  port = 0;
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly typed = new Map<string, Buffer>();
  private readonly corePort: number;

  private constructor(corePort: number) {
    this.corePort = corePort;
    this.server = createServer((client) => { this.accept(client); });
  }

  static async start(corePort: number): Promise<TerminalInputRecorder> {
    const recorder = new TerminalInputRecorder(corePort);
    await new Promise<void>((resolve) => recorder.server.listen(0, "127.0.0.1", resolve));
    const addr = recorder.server.address();
    if (addr === null || typeof addr === "string") throw new Error("input recorder did not bind a TCP port");
    recorder.port = addr.port;
    return recorder;
  }

  /** How many bytes the board has typed into `address` so far; pass it to `typedSince`. */
  offset(address: string): number {
    return this.typed.get(address)?.length ?? 0;
  }

  /** The bytes the board typed into `address` after the first `from` bytes, decoded as UTF-8. */
  typedSince(address: string, from = 0): string {
    return (this.typed.get(address) ?? Buffer.alloc(0)).subarray(from).toString("utf8");
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => { this.server.close(() => { resolve(); }); });
  }

  private keep(address: string, payload: Buffer): void {
    this.typed.set(address, Buffer.concat([this.typed.get(address) ?? Buffer.alloc(0), payload]));
  }

  private accept(client: Socket): void {
    const upstream = connect(this.corePort, "127.0.0.1");
    const channelOwners = new Map<number, string>();
    let boardSpeaksFramed = false;
    const fromBoard = new HerdrFramedParser({
      onHelloLine: (line) => { boardSpeaksFramed = FRAMED_HELLO_RE.test(line); },
      onFrame: (frame) => {
        if (!boardSpeaksFramed || frame.channel === 0 || frame.kind !== HERDR_FRAME_DATA) return;
        this.keep(channelOwners.get(frame.channel) ?? UNMAPPED_CHANNEL, frame.payload);
      },
      onProtocolError: () => { boardSpeaksFramed = false; },
    });
    const fromCore = new HerdrFramedParser({
      onHelloLine: () => undefined,
      onFrame: (frame) => {
        const reply = boardSpeaksFramed ? attachReply(frame) : null;
        if (reply !== null) channelOwners.set(reply.channel, reply.address);
      },
      onProtocolError: () => undefined,
    });
    for (const s of [client, upstream]) {
      this.sockets.add(s);
      s.on("error", () => { client.destroy(); upstream.destroy(); });
      s.on("close", () => { client.destroy(); upstream.destroy(); this.sockets.delete(s); });
    }
    client.on("data", (chunk: Buffer) => { fromBoard.push(chunk); upstream.write(chunk); });
    upstream.on("data", (chunk: Buffer) => { fromCore.push(chunk); client.write(chunk); });
  }
}
