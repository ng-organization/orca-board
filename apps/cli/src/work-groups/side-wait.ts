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
  | { readonly complete: false };

export interface WaitForSideConclusionOptions {
  readonly filePath: string;
  readonly sinceMs?: number;
  readonly marker?: string;
  readonly timeoutMs: number;
  readonly pollMs?: number;
  readonly probeTerminal?: () => Promise<SideTerminalProbeState>;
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
      readonly status: "aborted";
      readonly filePath: string;
      readonly marker: string;
      readonly elapsedMs: number;
    };

function isMissingFileError(err: unknown): boolean {
  if (typeof err === "object" && err !== null && "code" in err) {
    return err.code === "ENOENT" || err.code === "ENOTDIR";
  }
  return false;
}

async function defaultStatFile(
  filePath: string,
): Promise<SideConclusionFileStat | null> {
  try {
    const info = await stat(filePath);
    return { isFile: info.isFile(), mtimeMs: info.mtimeMs };
  } catch (err: unknown) {
    if (isMissingFileError(err)) return null;
    throw err;
  }
}

async function defaultReadFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err: unknown) {
    if (isMissingFileError(err)) return null;
    throw err;
  }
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

  const info = await statFile(options.filePath);
  if (info === null || !info.isFile || info.mtimeMs < options.sinceMs) {
    return { complete: false };
  }

  const content = await readText(options.filePath);
  if (content === null) {
    return { complete: false };
  }

  const nonEmptyLines = extractNonEmptyLines(content);
  if (nonEmptyLines[nonEmptyLines.length - 1] !== marker) {
    return { complete: false };
  }

  const firstLine = nonEmptyLines.length > 1 ? (nonEmptyLines[0] ?? "") : "";
  return { complete: true, firstLine, mtimeMs: info.mtimeMs };
}

function makeCompleted(
  filePath: string,
  marker: string,
  firstLine: string,
  elapsedMs: number,
): WaitForSideConclusionResult {
  return { status: "completed", filePath, marker, firstLine, elapsedMs };
}

async function evaluateTerminalProbe(
  probeTerminal: () => Promise<SideTerminalProbeState>,
  checkFile: () => Promise<SideConclusionCheckResult>,
  filePath: string,
  marker: string,
  elapsed: () => number,
): Promise<WaitForSideConclusionResult | null> {
  const state = await probeTerminal();
  if (state === "alive") return null;
  if (state === "abort") {
    return { status: "aborted", filePath, marker, elapsedMs: elapsed() };
  }
  const recheck = await checkFile();
  if (recheck.complete) {
    return makeCompleted(filePath, marker, recheck.firstLine, elapsed());
  }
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
    if (check.complete) {
      return makeCompleted(options.filePath, marker, check.firstLine, elapsed());
    }

    if (options.probeTerminal !== undefined) {
      const terminalOutcome = await evaluateTerminalProbe(
        options.probeTerminal,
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
