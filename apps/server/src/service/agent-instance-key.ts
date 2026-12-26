import { createHash } from "node:crypto";
import type { KnownCommandRule } from "../adapters/config-schema.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { isRecognizedAgentForeground } from "./agent-recognition.ts";

const INSTANCE_KEY_PREFIX = "inst:";

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/**
 * Computes the terminal-root prefix (`inst:<root>:`) from `created_ms` and `pid`.
 */
export function computeAgentInstanceRoot(
  terminal: Pick<HerdrTerminal, "created_ms" | "pid">,
): string {
  const pidPart = terminal.pid !== null && terminal.pid !== undefined ? String(terminal.pid) : "";
  return `${INSTANCE_KEY_PREFIX}${shortHash(`${String(terminal.created_ms)}:${pidPart}`)}:`;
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
  extraCommands?: readonly KnownCommandRule[],
): string | undefined {
  const rootPart = computeAgentInstanceRoot(terminal);
  const fg = terminal.foreground;
  if (fg === null || fg === undefined || fg.pid <= 0 || !isRecognizedAgentForeground(fg, extraCommands)) {
    return previousKey !== undefined && previousKey.startsWith(rootPart)
      ? previousKey
      : undefined;
  }
  return `${rootPart}${shortHash(String(fg.pid))}`;
}
