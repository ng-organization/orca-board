import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isValidUtf8Bytes } from "../shared/binary-text.ts";
import { OwnerQuoteCacheError } from "../shared/sqlite-cache-error.ts";
import { compareCodeUnitOrder, getErrorCode } from "../shared/types.ts";

export interface OwnerQuoteExcludeList {
  readonly sessions: ReadonlySet<string>;
  readonly cwdPrefixes: readonly string[];
  readonly digestHex: string;
}

export interface ConversationExcludeSubject {
  readonly pathSessionId: string;
  readonly recordSessionId?: string | null;
  readonly cwd?: string | null;
}

/**
 * Names the current meaning of `cwd` rules in the marks below. Bump it whenever that meaning
 * changes: rows judged under another one then carry a different mark and are judged again.
 */
const CWD_RULE_VERSION = "cwd-boundary-1";
const READ_HASH_BYTES = 32;

const EMPTY_LIST_DIGEST_HEX = computeExcludeDigest([], []);

function computeExcludeDigest(
  sessions: readonly string[],
  cwdPrefixes: readonly string[],
): string {
  // Older builds share the cache and store the same digest. A digest that differs between
  // builds would make each of them rewrite every row the other one just wrote.
  return createHash("sha256")
    .update(JSON.stringify([sessions, cwdPrefixes]), "utf8")
    .digest("hex");
}

/**
 * Returns an empty exclude list with a deterministic digest.
 */
export function emptyOwnerQuoteExcludeList(): OwnerQuoteExcludeList {
  return {
    sessions: new Set<string>(),
    cwdPrefixes: [],
    digestHex: EMPTY_LIST_DIGEST_HEX,
  };
}

function parseExcludeLine(
  rawLine: string,
  sessions: Set<string>,
  cwds: Set<string>,
): void {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return;
  const match = /^(\S+)\s+(.+)$/u.exec(trimmed);
  if (match === null) {
    throw new OwnerQuoteCacheError("exclude_list_invalid");
  }
  const keyword = match[1];
  const value = match[2]?.trim() ?? "";
  if (value.length === 0) {
    throw new OwnerQuoteCacheError("exclude_list_invalid");
  }
  if (keyword === "session") {
    sessions.add(value);
    return;
  }
  if (keyword === "cwd") {
    cwds.add(value);
    return;
  }
  throw new OwnerQuoteCacheError("exclude_list_invalid");
}

/**
 * Parses UTF-8 exclude-list text (`session <id>` / `cwd <directory>`), ignoring
 * blank lines and `#` comments and failing closed on any unknown directive or
 * missing value without embedding paths or entry values in errors.
 */
export function parseOwnerQuoteExcludeListText(text: string): OwnerQuoteExcludeList {
  const normalized = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const sessions = new Set<string>();
  const cwds = new Set<string>();
  for (const line of normalized.split(/\r?\n/u)) {
    parseExcludeLine(line, sessions, cwds);
  }
  if (sessions.size === 0 && cwds.size === 0) {
    return emptyOwnerQuoteExcludeList();
  }
  const sortedSessions = [...sessions].sort(compareCodeUnitOrder);
  const sortedCwds = [...cwds].sort(compareCodeUnitOrder);
  return {
    sessions,
    cwdPrefixes: sortedCwds,
    digestHex: computeExcludeDigest(sortedSessions, sortedCwds),
  };
}

/**
 * Loads and validates the local owner-quote exclude list file.
 * Missing files (`ENOENT` / `ENOTDIR`) yield an empty exclude list;
 * unreadable or malformed files fail closed with a path-free error.
 */
export function loadOwnerQuoteExcludeList(
  filePath: string | undefined,
): OwnerQuoteExcludeList {
  if (filePath === undefined) return emptyOwnerQuoteExcludeList();
  let rawBytes: Buffer;
  try {
    rawBytes = readFileSync(filePath);
  } catch (err: unknown) {
    const code = getErrorCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return emptyOwnerQuoteExcludeList();
    }
    throw new OwnerQuoteCacheError("exclude_list_unreadable", code ?? null);
  }
  if (!isValidUtf8Bytes(rawBytes)) {
    throw new OwnerQuoteCacheError("exclude_list_invalid");
  }
  return parseOwnerQuoteExcludeListText(rawBytes.toString("utf8"));
}

/**
 * Whether `cwd` is the rule's directory or lies below it; one trailing slash on the rule makes
 * no difference. `/` covers every absolute path.
 */
function isRuleDirectoryOrBelow(rule: string, cwd: string): boolean {
  const below = rule.endsWith("/") ? rule : `${rule}/`;
  return cwd === below.slice(0, -1) || cwd.startsWith(below);
}

/**
 * Reports whether a conversation matches any `session` or `cwd` rule in `list`.
 */
export function matchesExcludeList(
  list: OwnerQuoteExcludeList,
  subject: ConversationExcludeSubject,
): boolean {
  if (list.sessions.size === 0 && list.cwdPrefixes.length === 0) {
    return false;
  }
  if (subject.pathSessionId.length > 0 && list.sessions.has(subject.pathSessionId)) {
    return true;
  }
  if (
    subject.recordSessionId !== undefined &&
    subject.recordSessionId !== null &&
    subject.recordSessionId.length > 0 &&
    list.sessions.has(subject.recordSessionId)
  ) {
    return true;
  }
  const cwd = subject.cwd;
  if (cwd !== undefined && cwd !== null && cwd.length > 0) {
    return list.cwdPrefixes.some((rule) => isRuleDirectoryOrBelow(rule, cwd));
  }
  return false;
}

/**
 * The `head_hash` a row should carry once its verdict follows `list` as read today; equal to
 * the stored one when nothing is left to judge. Older builds never look at the marks:
 * - excluded rows hold only the mark, because earlier `cwd` rules excluded too much;
 * - included rows append it to the read hash, and only for rules with a trailing slash, the one
 *   form that excluded too little.
 * The mark names the list as well: an older build that switches a row to another list updates
 * the row's digest but leaves its `head_hash`, and such a row must be judged again.
 */
export function markJudgedHeadHash(
  list: OwnerQuoteExcludeList,
  row: { readonly excluded: number; readonly headHash: Buffer },
): Buffer {
  const isExcluded = row.excluded !== 0;
  const ruleChangeMatters = isExcluded
    ? list.cwdPrefixes.length > 0
    : list.cwdPrefixes.some((rule) => rule.length > 1 && rule.endsWith("/"));
  if (!ruleChangeMatters) return row.headHash;
  const mark = Buffer.concat([Buffer.from(CWD_RULE_VERSION), Buffer.from(list.digestHex, "hex")]);
  return isExcluded ? mark : Buffer.concat([readHashOfHeadHash(row.headHash), mark]);
}

/** Whether the row's stored verdict follows `list` as read today, so nothing is left to judge. */
export function isJudgedByList(
  list: OwnerQuoteExcludeList,
  row: { readonly excluded: number; readonly headHash: Buffer; readonly excludeHashHex: string },
): boolean {
  return (
    row.excludeHashHex === list.digestHex && markJudgedHeadHash(list, row).equals(row.headHash)
  );
}

/** The read hash of an included row, without the mark that may follow it. */
export function readHashOfHeadHash(headHash: Buffer): Buffer {
  return headHash.subarray(0, READ_HASH_BYTES);
}
