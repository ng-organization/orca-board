import { randomBytes } from "node:crypto";
import {
  RECENT_ERROR_ID_ALPHABET,
  RECENT_ERROR_ID_LENGTH,
  RECENT_ERROR_STEP_MAX_LENGTH,
  RECENT_ERROR_SUMMARY_MAX_LENGTH,
  RecentErrorIdSchema,
  replaceEmailLikeSubstrings,
  type ListRecentErrorsOutput,
  type RecentErrorEntry,
  type RecentErrorId,
} from "@orca-board/contract";
import {
  createDefaultSanitizerContext,
  sanitizeLogString,
  type RemoteMachineSanitizerEntry,
  type SanitizerContext,
} from "../adapters/log-sanitizer.ts";
import { scrubHomePaths, truncateUtf16Safe } from "../adapters/path-scrubber.ts";

const DEFAULT_MAX_RECENT_ERRORS = 100;
const FALLBACK_STEP = "server.unexpected";
const FALLBACK_SUMMARY = "Unexpected error";
const ANSI_CSI_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "gu");
const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const STACK_LINE_PATTERN = /^\s*(?:at\s+|Caused by:\s*)/iu;

export interface UnexpectedErrorLogger {
  error(event: string, fields?: Readonly<Record<string, unknown>>): void;
  sanitizeText?(raw: string): string;
}

interface RecordUnexpectedErrorInput {
  readonly step: string;
  readonly error: unknown;
  readonly retryable?: boolean;
  readonly event?: string;
  readonly logger?: UnexpectedErrorLogger;
}

export interface RecentErrorsServiceOptions {
  readonly logger?: UnexpectedErrorLogger;
  readonly sanitizerContext?: SanitizerContext;
  readonly maxEntries?: number;
  readonly now?: () => Date;
  readonly generateErrorId?: () => RecentErrorId;
}

export interface RecentErrorsService {
  recordUnexpectedError(input: RecordUnexpectedErrorInput): RecentErrorEntry;
  listRecentErrors(): ListRecentErrorsOutput;
  registerRemoteMachines(entries: readonly RemoteMachineSanitizerEntry[]): void;
}

function defaultGenerateErrorId(): RecentErrorId {
  const bytes = randomBytes(RECENT_ERROR_ID_LENGTH);
  let suffix = "";
  for (let i = 0; i < RECENT_ERROR_ID_LENGTH; i += 1) {
    const byte = bytes[i] ?? 0;
    suffix += RECENT_ERROR_ID_ALPHABET[byte & 31] ?? "0";
  }
  return RecentErrorIdSchema.parse(`E-${suffix}`);
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function scrubLocalHostShortName(text: string, hostName: string): string {
  const trimmed = hostName.trim();
  if (!trimmed.toLowerCase().endsWith(".local")) {
    return text;
  }
  const shortHost = trimmed.slice(0, -".local".length);
  if (shortHost.length < 4 || shortHost.toLowerCase() === "localhost") {
    return text;
  }
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_-])${escapeRegExp(shortHost)}(?![A-Za-z0-9_-])`,
    "giu",
  );
  return text.replace(pattern, "m1");
}

function extractRawErrorText(error: unknown): string {
  if (error instanceof Error) {
    const msg = error.message.trim();
    if (msg.length > 0) return msg;
    const name = error.name.trim();
    return name.length > 0 ? name : FALLBACK_SUMMARY;
  }
  if (typeof error === "string") return error;
  if (typeof error === "number" || typeof error === "boolean") return String(error);
  return FALLBACK_SUMMARY;
}

function stripStackLines(raw: string): string {
  const kept: string[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || STACK_LINE_PATTERN.test(trimmed)) continue;
    kept.push(trimmed);
  }
  return kept.length > 0 ? kept.join(" ") : FALLBACK_SUMMARY;
}

function collapseToSingleLine(text: string): string {
  return text
    .replace(ANSI_CSI_PATTERN, "")
    .replace(CONTROL_CHAR_PATTERN, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function sanitizeStep(rawStep: string): string {
  const cleaned = collapseToSingleLine(rawStep);
  if (cleaned.length === 0) return FALLBACK_STEP;
  const clipped = truncateUtf16Safe(cleaned, RECENT_ERROR_STEP_MAX_LENGTH).trim();
  return clipped.length > 0 ? clipped : FALLBACK_STEP;
}

function sanitizeSummary(
  error: unknown,
  context: SanitizerContext,
  logger: UnexpectedErrorLogger | undefined,
): string {
  let text = stripStackLines(extractRawErrorText(error));
  if (logger?.sanitizeText !== undefined) {
    text = logger.sanitizeText(text);
  }
  text = sanitizeLogString(text, context);
  text = scrubLocalHostShortName(text, context.hostName);
  text = replaceEmailLikeSubstrings(text, "[redacted-email]");
  text = scrubHomePaths(text, context.homeDir);
  const collapsed = collapseToSingleLine(text);
  if (collapsed.length === 0) return FALLBACK_SUMMARY;
  const clipped = truncateUtf16Safe(collapsed, RECENT_ERROR_SUMMARY_MAX_LENGTH).trim();
  return clipped.length > 0 ? clipped : FALLBACK_SUMMARY;
}

function allocateUniqueErrorId(
  generate: () => RecentErrorId,
  activeIds: ReadonlySet<string>,
): RecentErrorId {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = generate();
    if (!activeIds.has(candidate)) return candidate;
  }
  return generate();
}

class RecentErrorsServiceImpl implements RecentErrorsService {
  private readonly entries = new Map<string, RecentErrorEntry>();
  private readonly activeIds = new Set<string>();
  private readonly maxEntries: number;
  private readonly now: () => Date;
  private readonly generateErrorId: () => RecentErrorId;
  private readonly defaultLogger: UnexpectedErrorLogger | undefined;
  private sanitizerContext: SanitizerContext;

  constructor(options?: RecentErrorsServiceOptions) {
    this.defaultLogger = options?.logger;
    this.sanitizerContext = options?.sanitizerContext ?? createDefaultSanitizerContext();
    this.maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_RECENT_ERRORS);
    this.now = options?.now ?? (() => new Date());
    this.generateErrorId = options?.generateErrorId ?? defaultGenerateErrorId;
  }

  private evictIfNeeded(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.entries().next();
      if (oldest.done === true) break;
      const [oldestKey, oldestEntry] = oldest.value;
      this.entries.delete(oldestKey);
      this.activeIds.delete(oldestEntry.errorId);
    }
  }

  recordUnexpectedError(input: RecordUnexpectedErrorInput): RecentErrorEntry {
    const activeLogger = input.logger ?? this.defaultLogger;
    const step = sanitizeStep(input.step);
    const summary = sanitizeSummary(input.error, this.sanitizerContext, activeLogger);
    const fingerprint = `${step}\0${summary}`;
    const nowIso = this.now().toISOString();
    const existing = this.entries.get(fingerprint);

    let entry: RecentErrorEntry;
    if (existing !== undefined) {
      this.entries.delete(fingerprint);
      entry = {
        errorId: existing.errorId,
        step: existing.step,
        summary: existing.summary,
        retryable: input.retryable ?? existing.retryable,
        count: existing.count + 1,
        firstSeenAt: existing.firstSeenAt,
        lastSeenAt: nowIso,
      };
    } else {
      const errorId = allocateUniqueErrorId(this.generateErrorId, this.activeIds);
      this.activeIds.add(errorId);
      entry = {
        errorId,
        step,
        summary,
        retryable: input.retryable ?? false,
        count: 1,
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
      };
    }

    this.entries.set(fingerprint, entry);
    this.evictIfNeeded();

    activeLogger?.error(input.event ?? "api_unhandled_error", {
      errorId: entry.errorId,
      errorStep: entry.step,
      errorSummary: entry.summary,
      occurrenceCount: entry.count,
      error: input.error,
    });
    return entry;
  }

  listRecentErrors(): ListRecentErrorsOutput {
    return {
      items: [...this.entries.values()].reverse(),
    };
  }

  registerRemoteMachines(entries: readonly RemoteMachineSanitizerEntry[]): void {
    this.sanitizerContext = {
      ...this.sanitizerContext,
      remoteMachines: [...entries],
    };
  }
}

export function createRecentErrorsService(
  options?: RecentErrorsServiceOptions,
): RecentErrorsService {
  return new RecentErrorsServiceImpl(options);
}
