import { basename } from "node:path";
import {
  MAX_AGENT_NAME_LENGTH,
  type AgentProvider,
  type AgentStatus,
  type AgentSummary,
  type WaitingKind,
} from "@orca-board/contract";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { scrubHomePaths } from "../adapters/path-scrubber.ts";
import { isBuiltInStatusText, isTitleCurrent } from "./agent-activity-text.ts";
import {
  HERDR_PURPOSE_LABEL,
  HERDR_WHERE_LABEL,
  ORCA_NAME_LABEL,
  ORCA_PURPOSE_LABEL,
  parseHerdrAddress,
} from "./board-helpers.ts";
import { hasActiveBackgroundRecords } from "./watchdog-wait-commands.ts";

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
const CRASH_REASONS: ReadonlySet<string> = new Set(["killed", "holder_lost", "signaled"]);
const MAX_ACTIVITY_LENGTH = 500;

/** `unknown`: nothing herdr-core reported says whether the exit was normal or a crash. */
export type ExitClassification = "normal" | "crashed" | "unknown";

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
  // A bare `exited` says that it ended, not how, so it stays unknown like an unlisted reason.
  return reason !== null && CRASH_REASONS.has(reason) ? "crashed" : "unknown";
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
  waitingForBackground: boolean,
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
      return waitingForBackground
        ? { status: "working", waitingKind: null }
        : { status: "idle", waitingKind: null };
    case "done": {
      if (waitingForBackground) {
        return { status: "working", waitingKind: null };
      }
      const effectiveTurn = Math.max(turn, 1);
      return readUpToTurn < effectiveTurn
        ? { status: "new_reply", waitingKind: null }
        : { status: "idle", waitingKind: null };
    }
  }
}

export function computeLiveAgentStatus(params: {
  readonly status: HerdrStatus | null | undefined;
  /** Whether this terminal ever reported. Does not affect the result: see the empty-status case. */
  readonly reported: boolean;
  readonly turn: number;
  readonly readUpToTurn: number;
  readonly records?: HerdrTerminal["records"];
  /** Caller override from `BackgroundWaitTracker`; when omitted, any active record counts as waiting. */
  readonly waitingForBackground?: boolean;
}): ComputedAgentStatus {
  if (params.status !== null && params.status !== undefined) {
    const waitingForBackground =
      params.waitingForBackground ?? hasActiveBackgroundRecords(params.records);
    return computeLiveStatusFromReport(
      params.status,
      params.turn,
      params.readUpToTurn,
      waitingForBackground,
    );
  }
  // An empty status is never "idle", even if this terminal reported before: the agent may be a new
  // one in the same shell, exiting, suspended, or have lent the terminal to another program.
  return { status: "unreported", waitingKind: null };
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
 * What the terminal reports in its own words: OSC 7501 status, else the terminal title. Any change
 * in it is a sign of life; the board shows `describeAgentActivity` instead.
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
  return extractAgentTitle(terminal);
}

function extractAgentTitle(terminal: HerdrTerminal): string | null {
  return normalizeOptionalText(terminal.status?.title) ?? normalizeOptionalText(terminal.title);
}

/**
 * The line under an agent's name. Text the program reports is shown as is, except its built-in
 * status lines; while waiting or failed those stay too, because they may hold the reason.
 * Without such text the title is shown, but only while it is about the current round.
 * `published` is what the board shows for this agent so far. Strictly in memory, like `extractAgentActivity`.
 */
export function describeAgentActivity(
  terminal: HerdrTerminal,
  provider: AgentProvider,
  published: AgentSummary | undefined,
): string | null {
  if (terminal.state === "finished") {
    return null;
  }
  const state = terminal.status?.state;
  const msg = normalizeOptionalText(terminal.status?.msg);
  const needsOwner = state === "blocked" || state === "error";
  if (msg !== null && (needsOwner || !isBuiltInStatusText(provider, msg))) {
    return msg;
  }
  return isTitleCurrent(published, terminal) ? extractAgentTitle(terminal) : null;
}

export interface AgentDisplayParts {
  readonly name: string;
  readonly customName: string | null;
  readonly defaultFolderName: string | null;
}

const MAX_DEFAULT_FOLDER_LENGTH = 80;
const TERMINAL_ADDRESS_NAME_RE = /^(?:[A-Za-z0-9._-]+[:/])?t\d+p?$/iu;
const NUMERIC_TAB_INDEX_RE = /^\d+$/u;
const TRAILING_TAB_INDEX_WHERE_RE = /^(?:.+\s\/\s)?\d+$/u;
const HERDR_TITLE_LABEL = "title";
const WHERE_SEPARATOR = " / ";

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

/** A name tier fit to show: cleaned, and neither a terminal address nor a bare numeric tab index. */
export function normalizeNonAddressName(
  raw: string | null | undefined,
  address: string,
): string | null {
  const cleaned = normalizeDisplayText(raw, MAX_AGENT_NAME_LENGTH);
  if (
    cleaned === null ||
    NUMERIC_TAB_INDEX_RE.test(cleaned) ||
    isTerminalAddressLike(cleaned, address)
  ) {
    return null;
  }
  return cleaned;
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

function resolveMeaningfulWhereName(
  rawWhere: string | null,
  projectName: string | null | undefined,
): string | null {
  if (rawWhere === null) {
    return null;
  }
  const stripped = stripProjectPrefixFromWhere(rawWhere, projectName);
  if (NUMERIC_TAB_INDEX_RE.test(stripped) || TRAILING_TAB_INDEX_WHERE_RE.test(stripped)) {
    return null;
  }
  return stripped.slice(0, MAX_AGENT_NAME_LENGTH);
}

/**
 * Resolves an AI conversation's display parts in tiers:
 * 1. `orca.name` terminal label (`customName`)
 * 2. Herdr `where` terminal label when it carries a meaningful title rather than a numeric tab index
 * 3. herdr-core's terminal name, when it is neither an address nor pure digits
 * 4. `orca.purpose` / `purpose` terminal label when present and non-numeric
 * 5. the terminal's folder name (`defaultFolderName`); the front end joins it with the
 *    provider via the dictionary (`board.agent_default_name`), so no UI wording is built here.
 * Terminal addresses like `t2` or `t13p` and bare numeric tab indices are never used.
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
  const whereName = resolveMeaningfulWhereName(
    normalizeDisplayText(terminal.labels[HERDR_WHERE_LABEL]),
    projectName,
  );
  if (whereName !== null) {
    return { name: whereName, customName: null, defaultFolderName: null };
  }
  const terminalName = normalizeNonAddressName(terminal.name, terminal.address);
  if (terminalName !== null) {
    return { name: terminalName, customName: null, defaultFolderName: null };
  }
  const purposeName = normalizeNonAddressName(
    terminal.labels[ORCA_PURPOSE_LABEL] ?? terminal.labels[HERDR_PURPOSE_LABEL],
    terminal.address,
  );
  if (purposeName !== null) {
    return { name: purposeName, customName: null, defaultFolderName: null };
  }
  const folderName = extractFolderDisplayName(terminal, homeDir);
  return { name: folderName, customName: null, defaultFolderName: folderName };
}

/** The title part of a `where` label (`<project> / <title>`), or null when it is empty or a tab index. */
function extractWhereTitle(rawWhere: string | undefined): string | null {
  // Padding restores the separator's own spaces when trimming ate them (`orca-board / `).
  const padded = ` ${normalizeDisplayText(rawWhere) ?? ""} `;
  const separatorIdx = padded.indexOf(WHERE_SEPARATOR);
  const title = separatorIdx < 0 ? padded : padded.slice(separatorIdx + WHERE_SEPARATOR.length);
  return TRAILING_TAB_INDEX_WHERE_RE.test(title.trim())
    ? null
    : normalizeDisplayText(title, MAX_AGENT_NAME_LENGTH);
}

/**
 * Resolves a plain terminal's display name in tiers:
 * 1. `orca.name` terminal label
 * 2. `title` terminal label (not the window title the program reports, `terminal.title`)
 * 3. Herdr `where` terminal label: the part after its first ` / `, or the whole value without one,
 *    unless that is empty or a numeric tab index (`4`, `A / 4`)
 * 4. herdr-core's terminal name, as is (addresses and digits included)
 * 5. the terminal's short ID
 * Labels are cleaned of control characters and outer whitespace; blank ones count as unset.
 */
export function extractPlainTerminalDisplayName(terminal: HerdrTerminal): string {
  const labelName =
    normalizeDisplayText(terminal.labels[ORCA_NAME_LABEL], MAX_AGENT_NAME_LENGTH) ??
    normalizeDisplayText(terminal.labels[HERDR_TITLE_LABEL], MAX_AGENT_NAME_LENGTH) ??
    extractWhereTitle(terminal.labels[HERDR_WHERE_LABEL]);
  if (labelName !== null) {
    return labelName;
  }
  const named = terminal.name?.trim();
  if (named !== undefined && named.length > 0) {
    return named.slice(0, MAX_AGENT_NAME_LENGTH);
  }
  const slashIdx = terminal.address.lastIndexOf("/");
  const fallback =
    slashIdx >= 0 ? terminal.address.slice(slashIdx + 1) : terminal.address;
  return fallback.slice(0, MAX_AGENT_NAME_LENGTH);
}
