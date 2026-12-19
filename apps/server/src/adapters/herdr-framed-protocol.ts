import { parseJson } from "@orca-board/contract";
import { z } from "zod";

export const HERDR_FRAME_DATA = 0;
export const HERDR_FRAME_CREDIT = 1;
export const HERDR_FRAME_CLOSE = 2;
export const HERDR_FRAME_RESIZE = 3;
export const HERDR_FRAME_AUTOMATIC_INPUT = 6;
const HERDR_FRAME_HEADER_BYTES = 9;
export const MAX_HERDR_FRAME_BYTES = 16 * 1024 * 1024;

export interface HerdrDecodedFrame {
  readonly channel: number;
  readonly kind: number;
  readonly payload: Buffer;
}

export interface HerdrResizeDimensions {
  readonly cols: number;
  readonly rows: number;
}

const CloseReasonObjectSchema = z.object({
  reason: z.string().min(1),
});

const FramedRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});

export const FramedRpcMessageSchema = z.object({
  jsonrpc: z.literal("2.0").optional(),
  id: z.union([z.number().int(), z.string()]).optional(),
  result: z.unknown().optional(),
  error: FramedRpcErrorSchema.optional(),
});

export const FramedHelloResultSchema = z.object({
  framed: z.boolean().optional(),
});

export const FramedAttachResultSchema = z.object({
  channel: z.number().int().positive(),
  terminal: z.object({
    address: z.string().min(1),
    cols: z.number().int().min(1).max(65535).optional(),
    rows: z.number().int().min(1).max(65535).optional(),
    state: z.enum(["live", "finished"]).optional(),
  }),
});

export const FramedTerminalPingSchema = z.object({
  address: z.string().min(1),
  state: z.enum(["live", "finished"]).optional(),
  cols: z.number().int().min(1).max(65535).optional(),
  rows: z.number().int().min(1).max(65535).optional(),
});

export function assertAllowedReadOnlyFrame(channel: number, kind: number): void {
  if (
    channel === 0 ||
    kind === HERDR_FRAME_CREDIT ||
    kind === HERDR_FRAME_CLOSE ||
    kind === HERDR_FRAME_RESIZE
  ) {
    return;
  }
  const label =
    kind === HERDR_FRAME_DATA
      ? "DATA"
      : kind === HERDR_FRAME_AUTOMATIC_INPUT
        ? "AUTOMATIC_INPUT"
        : String(kind);
  throw new Error(
    `Read-only guard: forbidden outbound frame kind ${label} on attach channel ${String(channel)}`,
  );
}

export function encodeHerdrFrame(
  channel: number,
  kind: number,
  payload: Buffer,
): Buffer {
  const frame = Buffer.allocUnsafe(HERDR_FRAME_HEADER_BYTES + payload.length);
  frame.writeUInt32LE(channel >>> 0, 0);
  frame.writeUInt8(kind & 0xff, 4);
  frame.writeUInt32LE(payload.length >>> 0, 5);
  payload.copy(frame, HERDR_FRAME_HEADER_BYTES);
  return frame;
}

export function encodeHerdrCreditPayload(bytes: number): Buffer {
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt32LE(bytes >>> 0, 0);
  return buf;
}

export function encodeHerdrResizePayload(cols: number, rows: number): Buffer {
  if (
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    cols < 1 ||
    cols > 65535 ||
    rows < 1 ||
    rows > 65535
  ) {
    throw new RangeError(
      `Invalid herdr resize dimensions: ${String(cols)}x${String(rows)}`,
    );
  }
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt16LE(cols, 0);
  buf.writeUInt16LE(rows, 2);
  return buf;
}

export function decodeHerdrResizePayload(
  payload: Buffer,
): HerdrResizeDimensions | null {
  if (payload.length < 4) return null;
  const cols = payload.readUInt16LE(0);
  const rows = payload.readUInt16LE(2);
  if (cols < 1 || rows < 1) return null;
  return { cols, rows };
}

export function parseHerdrCloseReason(payload: Buffer): string {
  if (payload.length === 0) return "closed";
  const raw = payload.toString("utf8").trim();
  if (raw.length === 0) return "closed";
  try {
    const parsed = parseJson(raw, z.unknown());
    const obj = CloseReasonObjectSchema.safeParse(parsed);
    if (obj.success) return obj.data.reason;
    if (typeof parsed === "string" && parsed.trim().length > 0) {
      return parsed.trim();
    }
    return "closed";
  } catch (err: unknown) {
    return err instanceof Error ? raw : "closed";
  }
}

export interface HerdrFramedParserCallbacks {
  readonly onHelloLine: (line: string) => void;
  readonly onFrame: (frame: HerdrDecodedFrame) => void;
  readonly onProtocolError: (reason: string) => void;
}

export class HerdrFramedParser {
  private readonly callbacks: HerdrFramedParserCallbacks;
  private framed = false;
  private failed = false;
  private buffer: Buffer = Buffer.alloc(0);

  constructor(callbacks: HerdrFramedParserCallbacks) {
    this.callbacks = callbacks;
  }

  push(chunk: Buffer): void {
    if (this.failed || chunk.length === 0) return;
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    if (!this.framed && !this.consumeHelloLine()) return;
    this.consumeFrames();
  }

  private consumeHelloLine(): boolean {
    const nlIndex = this.buffer.indexOf(0x0a);
    if (nlIndex < 0) {
      if (this.buffer.length > MAX_HERDR_FRAME_BYTES) {
        this.fail("hello response exceeded maximum size");
      }
      return false;
    }
    const line = this.buffer.subarray(0, nlIndex).toString("utf8").trim();
    const restStart = nlIndex + 1;
    this.buffer =
      restStart >= this.buffer.length
        ? Buffer.alloc(0)
        : Buffer.from(this.buffer.subarray(restStart));
    this.framed = true;
    this.callbacks.onHelloLine(line);
    return !this.failed;
  }

  private consumeFrames(): void {
    while (!this.failed && this.buffer.length >= HERDR_FRAME_HEADER_BYTES) {
      const length = this.buffer.readUInt32LE(5);
      if (length > MAX_HERDR_FRAME_BYTES) {
        this.fail(`frame payload length ${String(length)} exceeded limit`);
        return;
      }
      const totalBytes = HERDR_FRAME_HEADER_BYTES + length;
      if (this.buffer.length < totalBytes) return;
      const channel = this.buffer.readUInt32LE(0);
      const kind = this.buffer.readUInt8(4);
      const payload = Buffer.from(
        this.buffer.subarray(HERDR_FRAME_HEADER_BYTES, totalBytes),
      );
      this.buffer =
        totalBytes >= this.buffer.length
          ? Buffer.alloc(0)
          : Buffer.from(this.buffer.subarray(totalBytes));
      this.callbacks.onFrame({ channel, kind, payload });
    }
  }

  private fail(reason: string): void {
    this.failed = true;
    this.buffer = Buffer.alloc(0);
    this.callbacks.onProtocolError(reason);
  }
}
