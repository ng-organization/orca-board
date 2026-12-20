import { basename } from "node:path";
import {
  MAX_AGENT_NAME_LENGTH,
  type AgentStatus,
  type WaitingKind,
} from "@orca-board/contract";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { scrubHomePaths } from "../adapters/path-scrubber.ts";
import { HERDR_WHERE_LABEL, ORCA_NAME_LABEL, parseHerdrAddress } from "./board-helpers.ts";

const POSIX_SIGNAL_EXIT_OFFSET = 128;
const NORMAL_SHUTDOWN_SIGNALS: ReadonlySet<number> = new Set([1, 2, 15]);
const NORMAL_SHUTDOWN_EXIT_CODES: ReadonlySet<number> = new Set([
  0,
  ...[...NORMAL_SHUTDOWN_SIGNALS].map((sig) => POSIX_SIGNAL_EXIT_OFFSET + sig),
]);
const NORMAL_SHUTDOWN_REASONS: ReadonlySet<string> = new Set([
  "server_stop",
  "host_shutdown",
  "stopped_by_restart",
]);
const MAX_ACTIVITY_LENGTH = 500;

export type ExitClassification = "normal" | "crashed";

export function classifyTerminalExit(terminal: {
  readonly exit_code?: number | null | undefined;
  readonly signal?: number | null | undefined;
  readonly reason?: string | null | undefined;
}): ExitClassification {
  const signal = terminal.signal ?? null;
  if (signal !== null) {
    return NORMAL_SHUTDOWN_SIGNALS.has(signal) ? "normal" : "crashed";
  }
  const exitCode = terminal.exit_code ?? null;
  if (exitCode !== null) {
    return NORMAL_SHUTDOWN_EXIT_CODES.has(exitCode) ? "normal" : "crashed";
  }
  const reason = terminal.reason ?? null;
  if (reason !== null && NORMAL_SHUTDOWN_REASONS.has(reason)) {
    return "normal";
  }
  if (reason === "killed" || reason === "holder_lost" || reason === "signaled") {
    return "crashed";
  }
  return "normal";
}

function mapBlockedKindToWaitingKind(
  kind: string | null | undefined,
): WaitingKind {
  if (kind === "question") {
    return "answer";
  }
  if (kind === "auth") {
    return "login";
  }
  return "approval";
}

export type ComputedAgentStatus =
  | { readonly status: "waiting"; readonly waitingKind: WaitingKind }
  | {
      readonly status: Exclude<AgentStatus, "waiting">;
      readonly waitingKind: null;
    };

function computeLiveStatusFromReport(
  report: HerdrStatus,
  turn: number,
  readUpToTurn: number,
): ComputedAgentStatus {
  switch (report.state) {
    case "working":
      return { status: "working", waitingKind: null };
    case "blocked":
      return {
        status: "waiting",
        waitingKind: mapBlockedKindToWaitingKind(report.kind),
      };
    case "error":
      return { status: "error", waitingKind: null };
    case "idle":
      return { status: "idle", waitingKind: null };
    case "done": {
      const effectiveTurn = Math.max(turn, 1);
      return readUpToTurn < effectiveTurn
        ? { status: "new_reply", waitingKind: null }
        : { status: "idle", waitingKind: null };
    }
  }
}

export function computeLiveAgentStatus(params: {
  readonly status: HerdrStatus | null | undefined;
  readonly reported: boolean;
  readonly turn: number;
  readonly readUpToTurn: number;
}): ComputedAgentStatus {
  if (params.status !== null && params.status !== undefined) {
    return computeLiveStatusFromReport(
      params.status,
      params.turn,
      params.readUpToTurn,
    );
  }
  return params.reported
    ? { status: "idle", waitingKind: null }
    : { status: "unreported", waitingKind: null };
}

function normalizeOptionalText(raw: string | undefined): string | null {
  if (raw === undefined) {
    return null;
  }
  const collapsed = raw.replace(/\s+/gu, " ").trim();
  if (collapsed.length === 0) {
    return null;
  }
  return collapsed.length > MAX_ACTIVITY_LENGTH
    ? collapsed.slice(0, MAX_ACTIVITY_LENGTH)
    : collapsed;
}

/**
 * Extracts in-memory activity description from OSC 7501 status or terminal title.
 * Must remain strictly in memory (never written to SQLite or logs per ADR 0013).
 */
export function extractAgentActivity(terminal: HerdrTerminal): string | null {
  if (terminal.state === "finished") {
    return null;
  }
  const fromMsg = normalizeOptionalText(terminal.status?.msg);
  if (fromMsg !== null) {
    return fromMsg;
  }
  const fromStatusTitle = normalizeOptionalText(terminal.status?.title);
  if (fromStatusTitle !== null) {
    return fromStatusTitle;
  }
  return normalizeOptionalText(terminal.title);
}

export interface AgentDisplayParts {
  readonly name: string;
  readonly customName: string | null;
  readonly defaultFolderName: string | null;
}

const MAX_DEFAULT_FOLDER_LENGTH = 80;
const TERMINAL_ADDRESS_NAME_RE = /^(?:[A-Za-z0-9._-]+[:/])?t\d+p?$/iu;

function normalizeDisplayText(raw: string | null | undefined, maxLength?: number): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  if (cleaned.length === 0) {
    return null;
  }
  return maxLength === undefined ? cleaned : cleaned.slice(0, maxLength);
}

function isTerminalAddressLike(candidate: string, address: string): boolean {
  const { rawLocalId } = parseHerdrAddress(address);
  if (candidate === address || candidate === rawLocalId) {
    return true;
  }
  return TERMINAL_ADDRESS_NAME_RE.test(candidate);
}

/** A name tier fit to show: cleaned, and not a terminal address standing in for a name. */
export function normalizeNonAddressName(
  raw: string | null | undefined,
  address: string,
): string | null {
  const cleaned = normalizeDisplayText(raw, MAX_AGENT_NAME_LENGTH);
  return cleaned === null || isTerminalAddressLike(cleaned, address) ? null : cleaned;
}

function extractFolderDisplayName(terminal: HerdrTerminal, homeDir?: string): string {
  const fgCwd = terminal.foreground?.cwd;
  const rawCwd = fgCwd !== undefined && fgCwd.length > 0 ? fgCwd : terminal.cwd;
  const scrubbed = scrubHomePaths(rawCwd, homeDir).replaceAll("\\", "/").replace(/\/+$/u, "");
  if (scrubbed.length === 0) {
    return "/";
  }
  if (scrubbed === "~") {
    return "~";
  }
  const base = normalizeDisplayText(basename(scrubbed), MAX_DEFAULT_FOLDER_LENGTH);
  return base ?? "/";
}

/**
 * Strips a leading `<projectName> / ` prefix from a Herdr `where` label so rows already
 * nested under that project do not repeat the project name.
 * Leaves other project prefixes, internal slashes, and values that would become empty intact.
 */
export function stripProjectPrefixFromWhere(
  whereLabel: string,
  projectName: string | null | undefined,
): string {
  if (projectName === undefined || projectName === null) {
    return whereLabel;
  }
  const trimmedProject = projectName.trim();
  if (trimmedProject.length === 0) {
    return whereLabel;
  }
  const prefix = `${trimmedProject} / `;
  if (!whereLabel.startsWith(prefix)) {
    return whereLabel;
  }
  const stripped = whereLabel.slice(prefix.length).trim();
  return stripped.length > 0 ? stripped : whereLabel;
}

/**
 * Resolves an AI conversation's display parts in four tiers:
 * 1. `orca.name` terminal label (`customName`)
 * 2. Herdr `where` terminal label (with leading `<projectName> / ` stripped when matched)
 * 3. herdr-core's terminal name, when it is not an address (someone named it on purpose,
 *    e.g. `hc run --name`; kept so that information is not lost)
 * 4. the terminal's folder name (`defaultFolderName`); the front end joins it with the
 *    provider via the dictionary (`board.agent_default_name`), so no UI wording is built here.
 * Terminal addresses like `t2` or `t13p` are never used.
 */
export function resolveAgentDisplayParts(
  terminal: HerdrTerminal,
  homeDir?: string,
  projectName?: string | null,
): AgentDisplayParts {
  const customName = normalizeDisplayText(terminal.labels[ORCA_NAME_LABEL], MAX_AGENT_NAME_LENGTH);
  if (customName !== null) {
    return { name: customName, customName, defaultFolderName: null };
  }
  const rawWhere = normalizeDisplayText(terminal.labels[HERDR_WHERE_LABEL]);
  if (rawWhere !== null) {
    return {
      name: stripProjectPrefixFromWhere(rawWhere, projectName).slice(0, MAX_AGENT_NAME_LENGTH),
      customName: null,
      defaultFolderName: null,
    };
  }
  const terminalName = normalizeNonAddressName(terminal.name, terminal.address);
  if (terminalName !== null) {
    return { name: terminalName, customName: null, defaultFolderName: null };
  }
  const folderName = extractFolderDisplayName(terminal, homeDir);
  return { name: folderName, customName: null, defaultFolderName: folderName };
}

export function extractPlainTerminalDisplayName(terminal: HerdrTerminal): string {
  const named = terminal.name?.trim();
  if (named !== undefined && named.length > 0) {
    return named.slice(0, MAX_AGENT_NAME_LENGTH);
  }
  const slashIdx = terminal.address.lastIndexOf("/");
  const fallback =
    slashIdx >= 0 ? terminal.address.slice(slashIdx + 1) : terminal.address;
  return fallback.slice(0, MAX_AGENT_NAME_LENGTH);
}
