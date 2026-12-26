import { createHash } from "node:crypto";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { isRecognizedAgentForeground } from "./agent-recognition.ts";

const INSTANCE_KEY_PREFIX = "inst:";

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/**
 * Computes an opaque instance identifier for an agent terminal from its creation
 * timestamp, root pid, and foreground pid without exposing raw OS pids to browsers.
 *
 * Uses a two-part hash (`inst:<root>:<fg>`) so that when `foreground` is absent,
 * has a non-positive pid, or is an unrecognized program, the previous key is reused
 * only if the terminal root (`created_ms`, `pid`) is unchanged; otherwise `undefined`.
 */
export function computeAgentInstanceKey(
  terminal: Pick<HerdrTerminal, "created_ms" | "pid" | "foreground">,
  previousKey?: string,
): string | undefined {
  const pidPart = terminal.pid !== null && terminal.pid !== undefined ? String(terminal.pid) : "";
  const rootPart = `${INSTANCE_KEY_PREFIX}${shortHash(`${String(terminal.created_ms)}:${pidPart}`)}:`;
  const fg = terminal.foreground;
  if (fg === null || fg === undefined || fg.pid <= 0 || !isRecognizedAgentForeground(fg)) {
    return previousKey !== undefined && previousKey.startsWith(rootPart)
      ? previousKey
      : undefined;
  }
  return `${rootPart}${shortHash(String(fg.pid))}`;
}
