import { readFile, stat } from "node:fs/promises";

export const DEFAULT_SIDE_CONCLUSION_MARKER = "REVIEW-DONE";
export const DEFAULT_SIDE_WAIT_TIMEOUT_SECONDS = 7_200;
export const DEFAULT_SIDE_WAIT_POLL_MS = 1_000;

export interface SideConclusionFileStat {
  readonly isFile: boolean;
  readonly mtimeMs: number;
}

export type SideStatFileFn = (
  filePath: string,
) => Promise<SideConclusionFileStat | null>;

export type SideReadFileFn = (filePath: string) => Promise<string | null>;

export type SideTerminalProbeState = "alive" | "stopped" | "abort";

export type SideTerminalProbeFn = (
  remainingMs: number,
) => Promise<SideTerminalProbeState>;

export interface IsSideConclusionCompleteOptions {
  readonly filePath: string;
  readonly sinceMs: number;
  readonly marker?: string;
  readonly statFile?: SideStatFileFn;
  readonly readFile?: SideReadFileFn;
}

export type SideConclusionCheckResult =
  | {
      readonly complete: true;
      readonly firstLine: string;
      readonly mtimeMs: number;
    }
  | { readonly complete: false; readonly readErrorCode?: string };

export interface WaitForSideConclusionOptions {
  readonly filePath: string;
  readonly sinceMs?: number;
  readonly marker?: string;
  readonly timeoutMs: number;
  readonly pollMs?: number;
  readonly probeTerminal?: SideTerminalProbeFn;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly statFile?: SideStatFileFn;
  readonly readFile?: SideReadFileFn;
}

export type WaitForSideConclusionResult =
  | {
      readonly status: "completed";
      readonly filePath: string;
      readonly marker: string;
      readonly firstLine: string;
      readonly elapsedMs: number;
    }
  | {
      readonly status: "timeout";
      readonly reason: "timeout";
      readonly filePath: string;
      readonly marker: string;
      readonly elapsedMs: number;
    }
  | {
      readonly status: "stopped_incomplete";
      readonly reason: "stopped_incomplete";
      readonly filePath: string;
      readonly marker: string;
      readonly elapsedMs: number;
    }
  | {
      readonly status: "read_failed";
      readonly reason: "read_failed";
      readonly filePath: string;
      readonly marker: string;
      readonly fsErrorCode: string;
      readonly elapsedMs: number;
    }
  | {
      readonly status: "aborted";
      readonly filePath: string;
      readonly marker: string;
      readonly elapsedMs: number;
    };

function extractFsErrorCode(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = err.code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return "UNKNOWN";
}

function isMissingFsCode(code: string): boolean {
  return code === "ENOENT" || code === "ENOTDIR";
}

async function defaultStatFile(
  filePath: string,
): Promise<SideConclusionFileStat | null> {
  const info = await stat(filePath);
  return { isFile: info.isFile(), mtimeMs: info.mtimeMs };
}

async function defaultReadFile(filePath: string): Promise<string | null> {
  return readFile(filePath, "utf8");
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function extractNonEmptyLines(content: string): readonly string[] {
  const lines: string[] = [];
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) lines.push(trimmed);
  }
  return lines;
}

export async function isSideConclusionComplete(
  options: IsSideConclusionCompleteOptions,
): Promise<SideConclusionCheckResult> {
  const marker = options.marker ?? DEFAULT_SIDE_CONCLUSION_MARKER;
  const statFile = options.statFile ?? defaultStatFile;
  const readText = options.readFile ?? defaultReadFile;

  let info: SideConclusionFileStat | null;
  let content: string | null;
  try {
    info = await statFile(options.filePath);
    if (info === null || !info.isFile || info.mtimeMs < options.sinceMs) {
      return { complete: false };
    }
    content = await readText(options.filePath);
  } catch (err: unknown) {
    const code = extractFsErrorCode(err);
    return isMissingFsCode(code) ? { complete: false } : { complete: false, readErrorCode: code };
  }

  if (content === null) return { complete: false };
  const nonEmptyLines = extractNonEmptyLines(content);
  if (nonEmptyLines[nonEmptyLines.length - 1] !== marker) {
    return { complete: false };
  }
  const firstLine = nonEmptyLines.length > 1 ? (nonEmptyLines[0] ?? "") : "";
  return { complete: true, firstLine, mtimeMs: info.mtimeMs };
}

function toCheckTerminalOutcome(
  check: SideConclusionCheckResult,
  filePath: string,
  marker: string,
  elapsedMs: number,
): WaitForSideConclusionResult | null {
  if (check.complete) {
    return { status: "completed", filePath, marker, firstLine: check.firstLine, elapsedMs };
  }
  if (check.readErrorCode !== undefined) {
    return {
      status: "read_failed",
      reason: "read_failed",
      filePath,
      marker,
      fsErrorCode: check.readErrorCode,
      elapsedMs,
    };
  }
  return null;
}

async function evaluateTerminalProbe(
  probeTerminal: SideTerminalProbeFn,
  remainingMs: number,
  checkFile: () => Promise<SideConclusionCheckResult>,
  filePath: string,
  marker: string,
  elapsed: () => number,
): Promise<WaitForSideConclusionResult | null> {
  const state = await probeTerminal(remainingMs);
  if (state === "alive") return null;
  if (state === "abort") {
    return { status: "aborted", filePath, marker, elapsedMs: elapsed() };
  }
  const recheck = await checkFile();
  const recheckedOutcome = toCheckTerminalOutcome(recheck, filePath, marker, elapsed());
  if (recheckedOutcome !== null) return recheckedOutcome;
  return {
    status: "stopped_incomplete",
    reason: "stopped_incomplete",
    filePath,
    marker,
    elapsedMs: elapsed(),
  };
}

export async function waitForSideConclusion(
  options: WaitForSideConclusionOptions,
): Promise<WaitForSideConclusionResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const marker = options.marker ?? DEFAULT_SIDE_CONCLUSION_MARKER;
  const pollMs = options.pollMs ?? DEFAULT_SIDE_WAIT_POLL_MS;
  const startedAt = now();
  const sinceMs = options.sinceMs ?? startedAt;
  const deadline = startedAt + Math.max(0, options.timeoutMs);
  const elapsed = (): number => Math.max(0, now() - startedAt);

  const checkFile = (): Promise<SideConclusionCheckResult> =>
    isSideConclusionComplete({
      filePath: options.filePath,
      sinceMs,
      marker,
      ...(options.statFile !== undefined ? { statFile: options.statFile } : {}),
      ...(options.readFile !== undefined ? { readFile: options.readFile } : {}),
    });

  for (;;) {
    const check = await checkFile();
    const fileOutcome = toCheckTerminalOutcome(check, options.filePath, marker, elapsed());
    if (fileOutcome !== null) return fileOutcome;

    const beforeProbeRemainingMs = deadline - now();
    if (options.probeTerminal !== undefined && beforeProbeRemainingMs > 0) {
      const terminalOutcome = await evaluateTerminalProbe(
        options.probeTerminal,
        beforeProbeRemainingMs,
        checkFile,
        options.filePath,
        marker,
        elapsed,
      );
      if (terminalOutcome !== null) return terminalOutcome;
    }

    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      return {
        status: "timeout",
        reason: "timeout",
        filePath: options.filePath,
        marker,
        elapsedMs: elapsed(),
      };
    }

    await sleep(Math.min(pollMs, remainingMs));
  }
}
