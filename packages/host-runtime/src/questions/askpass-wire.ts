import { join } from "node:path";

/**
 * Wire format of the private askpass socket, shared by the board server and the
 * `orca sudo` / `orca askpass` commands.
 *
 * Frame: [1 byte type][4 bytes big-endian body length][body]. Type 1 carries a
 * UTF-8 JSON control message, type 2 the raw password bytes without a newline.
 */
export const ASKPASS_FRAME_HEADER_BYTES = 5;
export const ASKPASS_CONTROL_FRAME = 1;
export const ASKPASS_PASSWORD_FRAME = 2;
export const MAX_ASKPASS_CONTROL_BYTES = 256 * 1024;
export const MAX_ASKPASS_PASSWORD_BYTES = 1024;

export type AskpassProgram = "sudo" | "ssh-add" | "ssh-keygen";
export type AskpassOutcome = "approved" | "rejected" | "expired" | "cancelled";
export type AskpassErrorCode = "BAD_MESSAGE" | "VERSION_MISMATCH" | "UNKNOWN_SESSION" | "BUSY";

export interface AskpassCommand {
  readonly program: AskpassProgram;
  /** Everything after `--`; never empty. */
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly reason: string;
  readonly terminalId: string | null;
}

export type AskpassControlMessage =
  | (AskpassCommand & { readonly v: 1; readonly type: "open" })
  | { readonly v: 1; readonly type: "opened"; readonly sessionToken: string }
  | { readonly v: 1; readonly type: "outcome"; readonly requestId: string; readonly outcome: AskpassOutcome }
  | { readonly v: 1; readonly type: "claim"; readonly sessionToken: string; readonly prompt: string }
  | { readonly v: 1; readonly type: "pending"; readonly requestId: string; readonly expiresAt: string }
  | { readonly v: 1; readonly type: "denied"; readonly reason: Exclude<AskpassOutcome, "approved"> }
  | { readonly v: 1; readonly type: "error"; readonly code: AskpassErrorCode };

export function resolveAskpassSocketPath(stateDir: string): string {
  return join(stateDir, "askpass", "askpass.sock");
}

function encodeFrame(type: number, body: Buffer, maxBodyBytes: number): Buffer {
  if (body.length < 1 || body.length > maxBodyBytes) {
    throw new RangeError(
      `askpass frame type ${String(type)} must carry 1 to ${String(maxBodyBytes)} bytes, got ${String(body.length)}`,
    );
  }
  // Buffer.alloc never uses the shared pool, so wiping the frame wipes every byte of it.
  const frame = Buffer.alloc(ASKPASS_FRAME_HEADER_BYTES + body.length);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(body.length, 1);
  body.copy(frame, ASKPASS_FRAME_HEADER_BYTES);
  return frame;
}

export function encodeAskpassControlFrame(message: AskpassControlMessage): Buffer {
  return encodeFrame(ASKPASS_CONTROL_FRAME, Buffer.from(JSON.stringify(message), "utf8"), MAX_ASKPASS_CONTROL_BYTES);
}

/** The returned frame holds a copy of the password: wipe both once the write callback has fired. */
export function encodeAskpassPasswordFrame(password: Buffer): Buffer {
  return encodeFrame(ASKPASS_PASSWORD_FRAME, password, MAX_ASKPASS_PASSWORD_BYTES);
}
