import { resolve } from "node:path";
import {
  DEFAULT_OWNER_QUOTE_DAYS,
  OwnerQuoteCacheError,
  OwnerQuoteTooRepetitiveError,
  checkTextWithPublicMainCache,
  getErrorCode,
  resolveDefaultOwnerQuoteCacheDir,
  resolveDefaultOwnerQuoteExcludeFile,
  resolveDefaultOwnerQuoteRoots,
  resolveNonShimGitBinary,
  updateOwnerQuoteCache,
} from "@orca-board/leak-scan";
import { readStreamToBuffer } from "../scan/types.ts";
import { runCliIfMain } from "../../quality/check-shared.ts";
import { sanitizeOwnerQuoteCodeToken } from "./owner-quote-pass.ts";

type Subcommand = "update" | "check";

const ISO_8601_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/iu;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/u;
const DAY_MS = 86_400_000;
/** A name, a slash and a name, or a file name with an extension. Only decides whether to add the hint. */
const PATH_LIKE_RE = /[\p{L}\p{N}_.-]\/[\p{L}\p{N}_.-]|[\p{L}\p{N}_-]\.[A-Za-z][A-Za-z0-9]{0,7}(?![\p{L}\p{N}])/u;
const PUBLIC_PATH_HINT = "整段都是公开文件路径的，推送时可能会放过，以推送那次为准\n";

interface ParsedCliArgs {
  readonly subcommand: Subcommand;
  readonly roots: readonly string[];
  readonly cacheDir: string | undefined;
  readonly days: number;
  readonly nowMs: number | undefined;
  readonly excludeFile: string | undefined;
  readonly repo: string | undefined;
  readonly remote: string;
}

class CliUsageError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "CliUsageError";
    this.reason = reason;
  }
}

function readNextFlagValue(
  argv: readonly string[],
  index: number,
  reason: string,
): string {
  const value = argv[index + 1];
  if (value === undefined || value.length === 0) {
    throw new CliUsageError(reason);
  }
  return value;
}

function readOptionValue(
  argv: readonly string[],
  index: number,
  flag: string,
  reason: string,
): { readonly value: string; readonly consumed: number } | null {
  const arg = argv[index] ?? "";
  if (arg === flag) {
    return { value: readNextFlagValue(argv, index, reason), consumed: 2 };
  }
  const prefix = `${flag}=`;
  if (arg.startsWith(prefix)) {
    const value = arg.slice(prefix.length);
    if (value.length === 0) throw new CliUsageError(reason);
    return { value, consumed: 1 };
  }
  return null;
}

function parsePositiveDays(raw: string): number {
  if (!POSITIVE_INT_RE.test(raw)) {
    throw new CliUsageError("invalid_days");
  }
  const days = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(days) || days < 1 || !Number.isSafeInteger(days * DAY_MS)) {
    throw new CliUsageError("invalid_days");
  }
  return days;
}

function parseIsoNowMs(raw: string): number {
  const trimmed = raw.trim();
  if (!ISO_8601_RE.test(trimmed)) {
    throw new CliUsageError("invalid_now");
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new CliUsageError("invalid_now");
  }
  return parsed;
}

interface MutableCliState {
  readonly roots: string[];
  cacheDir: string | undefined;
  days: number;
  nowMs: number | undefined;
  excludeFile: string | undefined;
  repo: string | undefined;
  remote: string | undefined;
}

type CliFlagHandler = (state: MutableCliState, value: string, rawSub: Subcommand) => void;

const CLI_FLAG_TABLE: Readonly<Record<string, { readonly reason: string; readonly apply: CliFlagHandler }>> = {
  "--roots": { reason: "missing_roots_value", apply: (s, v) => { s.roots.push(v); } },
  "--cache-dir": { reason: "missing_cache_dir_value", apply: (s, v) => { s.cacheDir = v; } },
  "--days": { reason: "missing_days_value", apply: (s, v) => { s.days = parsePositiveDays(v); } },
  "--now": { reason: "missing_now_value", apply: (s, v) => { s.nowMs = parseIsoNowMs(v); } },
  "--exclude-file": { reason: "missing_exclude_file_value", apply: (s, v) => { s.excludeFile = v; } },
  "--repo": {
    reason: "missing_repo_value",
    apply: (s, v, sub) => {
      if (sub !== "check") throw new CliUsageError("unknown_option");
      s.repo = v;
    },
  },
  "--remote": {
    reason: "missing_remote_value",
    apply: (s, v, sub) => {
      if (sub !== "check") throw new CliUsageError("unknown_option");
      s.remote = v;
    },
  },
};

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const rawSub = argv[0];
  if (rawSub !== "update" && rawSub !== "check") {
    throw new CliUsageError("unknown_subcommand");
  }
  const state: MutableCliState = {
    roots: [],
    cacheDir: undefined,
    days: DEFAULT_OWNER_QUOTE_DAYS,
    nowMs: undefined,
    excludeFile: undefined,
    repo: undefined,
    remote: undefined,
  };
  for (let i = 1; i < argv.length; ) {
    const arg = argv[i] ?? "";
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    const handler = CLI_FLAG_TABLE[flagName];
    if (handler === undefined) throw new CliUsageError("unknown_option");
    const opt = readOptionValue(argv, i, flagName, handler.reason);
    if (opt === null) throw new CliUsageError("unknown_option");
    handler.apply(state, opt.value, rawSub);
    i += opt.consumed;
  }
  if (state.remote !== undefined && state.repo === undefined) {
    throw new CliUsageError("missing_repo");
  }
  return {
    subcommand: rawSub,
    roots: state.roots,
    cacheDir: state.cacheDir,
    days: state.days,
    nowMs: state.nowMs,
    excludeFile: state.excludeFile,
    repo: state.repo,
    remote: state.remote ?? "origin",
  };
}

/**
 * Formats an error into a fixed, path-free and quote-free diagnostic line
 * suitable for stderr (acceptance criterion 6).
 */
function formatSafeErrorLine(err: unknown): string {
  if (err instanceof CliUsageError) {
    return `owner-quote: ${err.reason}\n`;
  }
  if (err instanceof OwnerQuoteCacheError) {
    const detail = sanitizeOwnerQuoteCodeToken(err.fsCode ?? undefined);
    return detail !== null
      ? `owner-quote: ${err.code} (${detail})\n`
      : `owner-quote: ${err.code}\n`;
  }
  if (err instanceof OwnerQuoteTooRepetitiveError) {
    return "owner-quote: too_repetitive（内容重复太多查不了，按拦下；请拆小再查）\n";
  }
  const fsCode = sanitizeOwnerQuoteCodeToken(getErrorCode(err));
  if (fsCode !== null) {
    return `owner-quote: io_error (${fsCode})\n`;
  }
  return "owner-quote: internal_error\n";
}

function resolveCliLocations(
  parsed: ParsedCliArgs,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): { readonly roots: readonly string[]; readonly cacheDir: string; readonly excludeFile: string } {
  return {
    roots: parsed.roots.length > 0 ? parsed.roots.map((dir) => resolve(cwd, dir)) : resolveDefaultOwnerQuoteRoots(env),
    cacheDir: parsed.cacheDir !== undefined ? resolve(cwd, parsed.cacheDir) : resolveDefaultOwnerQuoteCacheDir(env),
    excludeFile: parsed.excludeFile !== undefined ? resolve(cwd, parsed.excludeFile) : resolveDefaultOwnerQuoteExcludeFile(env),
  };
}

export async function runOwnerQuoteCli(params: {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly readStdin?: () => Promise<Buffer>;
  readonly writeStdout?: (text: string) => void;
  readonly writeStderr?: (text: string) => void;
}): Promise<number> {
  const cwd = params.cwd ?? process.cwd();
  const env = params.env ?? process.env;
  const writeStdout = params.writeStdout ?? ((t: string) => process.stdout.write(t));
  const writeStderr = params.writeStderr ?? ((t: string) => process.stderr.write(t));
  const readStdin = params.readStdin ?? (() => readStreamToBuffer(process.stdin));

  try {
    const parsed = parseCliArgs(params.argv);
    const { roots, cacheDir, excludeFile } = resolveCliLocations(parsed, cwd, env);
    if (parsed.subcommand === "update") {
      const result = updateOwnerQuoteCache({ roots, cacheDir, excludeFile });
      writeStdout(`${JSON.stringify({ files: result.files, bytesRead: result.bytesRead, ms: result.ms })}\n`);
      return 0;
    }

    const text = (await readStdin()).toString("utf8");
    const rawGit = env["ORCA_BOARD_REAL_GIT"]?.trim();
    const gitBin = rawGit !== undefined && rawGit.length > 0 ? rawGit : resolveNonShimGitBinary("git", env);
    const result = await checkTextWithPublicMainCache({
      roots,
      cacheDir,
      excludeFile,
      days: parsed.days,
      ...(parsed.nowMs !== undefined ? { nowMs: parsed.nowMs } : {}),
      text,
      ...(parsed.repo !== undefined
        ? {
            publicMain: {
              gitBin,
              repoDir: resolve(cwd, parsed.repo),
              remoteName: parsed.remote,
              env,
            },
          }
        : {}),
    });
    writeStdout(
      `${JSON.stringify({
        matched: result.matched,
        mode: result.mode,
        scoreUnits: result.scoreUnits,
        ms: result.ms,
      })}\n`,
    );
    if (result.matched && PATH_LIKE_RE.test(text)) writeStderr(PUBLIC_PATH_HINT);
    return result.matched ? 1 : 0;
  } catch (err: unknown) {
    writeStderr(formatSafeErrorLine(err));
    return 2;
  }
}

runCliIfMain(import.meta.url, "owner-quote", async () => {
  process.exitCode = await runOwnerQuoteCli({ argv: process.argv.slice(2) });
});
