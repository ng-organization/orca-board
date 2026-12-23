import { isUtf8 } from "node:buffer";
import type { ZodType } from "zod";
import {
  ASKPASS_CONTROL_FRAME,
  ASKPASS_FRAME_HEADER_BYTES,
  ASKPASS_PASSWORD_FRAME,
  MAX_ASKPASS_CONTROL_BYTES,
  MAX_ASKPASS_PASSWORD_BYTES,
  type AskpassControlMessage,
} from "./askpass-wire.ts";

export type AskpassFrame =
  | { readonly kind: "control"; readonly message: AskpassControlMessage }
  /** The receiver owns the buffer and must wipe it. */
  | { readonly kind: "password"; readonly password: Buffer }
  /** The stream cannot be trusted any more: always the last frame a decoder yields. */
  | { readonly kind: "invalid"; readonly code: "BAD_MESSAGE" | "VERSION_MISMATCH" };

export interface AskpassFrameDecoder {
  /** Yields the frames completed by this chunk. Password bytes inside the chunk are wiped once taken. */
  push(chunk: Buffer): readonly AskpassFrame[];
  /** Wipes a half-received frame and ignores everything after it. Call it when the connection is gone. */
  dispose(): void;
}

type ControlParser = (body: Buffer) => AskpassFrame;

const MAX_REASON_CHARACTERS = 500;
const BAD_MESSAGE: AskpassFrame = { kind: "invalid", code: "BAD_MESSAGE" };

async function loadControlParser(): Promise<ControlParser> {
  // Imported on demand: loading host-runtime must not pull in contract or zod (#257).
  const [{ parseJson }, { z }] = await Promise.all([import("@orca-board/contract"), import("zod")]);
  const v = z.literal(1);
  const id = z.string().min(1);
  const reason = z.string().refine((text) => {
    const characters = Array.from(text).length;
    return characters >= 1 && characters <= MAX_REASON_CHARACTERS;
  });
  const messageSchema: ZodType<AskpassControlMessage> = z.discriminatedUnion("type", [
    z.object({
      v,
      type: z.literal("open"),
      program: z.enum(["sudo", "ssh-add", "ssh-keygen"]),
      argv: z.array(z.string()).min(1),
      cwd: z.string(),
      reason,
      terminalId: z.string().nullable(),
    }),
    z.object({ v, type: z.literal("opened"), sessionToken: z.string().regex(/^[0-9a-f]{64}$/u) }),
    z.object({
      v,
      type: z.literal("outcome"),
      requestId: id,
      outcome: z.enum(["approved", "rejected", "expired", "cancelled"]),
    }),
    z.object({ v, type: z.literal("claim"), sessionToken: id, prompt: z.string() }),
    z.object({ v, type: z.literal("pending"), requestId: id, expiresAt: z.iso.datetime() }),
    z.object({ v, type: z.literal("denied"), reason: z.enum(["rejected", "expired", "cancelled"]) }),
    z.object({
      v,
      type: z.literal("error"),
      code: z.enum(["BAD_MESSAGE", "VERSION_MISMATCH", "UNKNOWN_SESSION", "BUSY"]),
    }),
  ]);
  const envelopeSchema = z.looseObject({ v: z.number() });

  return (body) => {
    if (!isUtf8(body)) return BAD_MESSAGE;
    try {
      const envelope = parseJson(body.toString("utf8"), envelopeSchema);
      if (envelope.v !== 1) return { kind: "invalid", code: "VERSION_MISMATCH" };
      return { kind: "control", message: messageSchema.parse(envelope) };
    } catch (err: unknown) {
      if (err instanceof SyntaxError || err instanceof z.ZodError) return BAD_MESSAGE;
      throw err;
    }
  };
}

function isAcceptableFrame(type: number, bodyBytes: number): boolean {
  if (bodyBytes < 1) return false;
  if (type === ASKPASS_CONTROL_FRAME) return bodyBytes <= MAX_ASKPASS_CONTROL_BYTES;
  return type === ASKPASS_PASSWORD_FRAME && bodyBytes <= MAX_ASKPASS_PASSWORD_BYTES;
}

class FrameDecoder implements AskpassFrameDecoder {
  private readonly parseControl: ControlParser;
  private readonly header = Buffer.alloc(ASKPASS_FRAME_HEADER_BYTES);
  private headerBytes = 0;
  private body: Buffer | null = null;
  private bodyBytes = 0;
  private stopped = false;

  constructor(parseControl: ControlParser) {
    this.parseControl = parseControl;
  }

  push(chunk: Buffer): readonly AskpassFrame[] {
    const frames: AskpassFrame[] = [];
    let rest = chunk;
    while (rest.length > 0 && !this.stopped) {
      const taken = this.body === null ? this.takeHeader(rest) : this.takeBody(rest, this.body);
      rest = rest.subarray(taken.bytes);
      if (taken.frame === null) continue;
      frames.push(taken.frame);
      if (taken.frame.kind === "invalid") this.dispose();
    }
    return frames;
  }

  dispose(): void {
    this.stopped = true;
    this.body?.fill(0);
    this.body = null;
  }

  private takeHeader(chunk: Buffer): { readonly bytes: number; readonly frame: AskpassFrame | null } {
    const bytes = chunk.copy(this.header, this.headerBytes);
    this.headerBytes += bytes;
    if (this.headerBytes < ASKPASS_FRAME_HEADER_BYTES) return { bytes, frame: null };
    this.headerBytes = 0;
    const bodyBytes = this.header.readUInt32BE(1);
    if (!isAcceptableFrame(this.header.readUInt8(0), bodyBytes)) return { bytes, frame: BAD_MESSAGE };
    this.body = Buffer.alloc(bodyBytes);
    this.bodyBytes = 0;
    return { bytes, frame: null };
  }

  private takeBody(chunk: Buffer, body: Buffer): { readonly bytes: number; readonly frame: AskpassFrame | null } {
    const isPassword = this.header.readUInt8(0) === ASKPASS_PASSWORD_FRAME;
    const bytes = chunk.copy(body, this.bodyBytes);
    if (isPassword) chunk.fill(0, 0, bytes);
    this.bodyBytes += bytes;
    if (this.bodyBytes < body.length) return { bytes, frame: null };
    // Handed over, not copied: no password bytes stay behind in the decoder.
    this.body = null;
    return { bytes, frame: isPassword ? { kind: "password", password: body } : this.parseControl(body) };
  }
}

let controlParser: Promise<ControlParser> | null = null;

/** Async only because the message schemas load on first use; push() itself is synchronous. */
export async function createAskpassFrameDecoder(): Promise<AskpassFrameDecoder> {
  controlParser ??= loadControlParser();
  return new FrameDecoder(await controlParser);
}
