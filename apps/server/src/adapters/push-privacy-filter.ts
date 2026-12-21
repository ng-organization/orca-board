import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { t, type Locale } from "@orca-board/i18n";
import {
  resolvePrivateConfigPath,
  scanLines as defaultScanLines,
  type LeakScanResult,
  type ScanSourceLine,
} from "@orca-board/leak-scan";
import type { ServerLogger } from "./logger.ts";

const DEFAULT_GITLEAKS_BIN = "gitleaks";
const MAX_CACHE_ENTRIES = 256;
const PROJECT_LINE_LOCATION = "projectName";
const AI_LINE_LOCATION = "aiName";

const KNOWN_AI_PROGRAM_MATCHERS: readonly {
  readonly label: string;
  readonly pattern: RegExp;
}[] = [
  { label: "Claude", pattern: /\bclaude\b/iu },
  { label: "agy", pattern: /\bagy\b/iu },
  { label: "Codex", pattern: /\bcodex\b/iu },
  { label: "Gemini", pattern: /\bgemini\b/iu },
  { label: "Cursor", pattern: /\bcursor\b/iu },
  { label: "Aider", pattern: /\baider\b/iu },
];

export type PushLeakScanner = (params: {
  readonly lines: readonly ScanSourceLine[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly gitleaksBin: string;
  readonly privateConfigPath?: string;
}) => Promise<LeakScanResult>;

export interface PushPrivacyFilterOptions {
  readonly scanLines?: PushLeakScanner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly privateConfigPath?: string;
  readonly gitleaksBin?: string;
  readonly logger?: Pick<ServerLogger, "warn">;
}

export interface PushPrivacyFilterInput {
  readonly projectName: string;
  readonly aiName: string;
  readonly locale?: Locale;
}

export interface PushPrivacyFilterResult {
  readonly projectName: string;
  readonly aiName: string;
  readonly projectReplaced: boolean;
  readonly aiReplaced: boolean;
}

export interface PushPrivacyFilter {
  filter(input: PushPrivacyFilterInput): Promise<PushPrivacyFilterResult>;
}

interface CacheEntry {
  readonly projectHit: boolean;
  readonly aiHit: boolean;
  readonly aiCleanProgram: string | null;
}

type ConfigProbeResult =
  | { readonly kind: "ok"; readonly mtimeMs: number; readonly size: number }
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable" };

function isEnoentError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    err.code === "ENOENT"
  );
}

async function readConfigSignature(
  privateConfigPath: string,
): Promise<ConfigProbeResult> {
  try {
    const info = await stat(privateConfigPath);
    if (!info.isFile()) return { kind: "unreadable" };
    return { kind: "ok", mtimeMs: info.mtimeMs, size: info.size };
  } catch (err: unknown) {
    if (isEnoentError(err)) return { kind: "missing" };
    if (typeof err === "object" && err !== null && "code" in err) {
      return { kind: "unreadable" };
    }
    throw err;
  }
}

function buildCacheKey(
  projectName: string,
  aiName: string,
  configPath: string,
  signature: { readonly mtimeMs: number; readonly size: number },
): string {
  return `${projectName}\0${aiName}\0${configPath}\0${String(signature.mtimeMs)}\0${String(signature.size)}`;
}

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done !== true) {
      cache.delete(oldest.value);
    }
  }
  cache.set(key, value);
}

function detectKnownAiProgram(rawAiName: string): string | null {
  for (const matcher of KNOWN_AI_PROGRAM_MATCHERS) {
    if (matcher.pattern.test(rawAiName)) {
      return matcher.label;
    }
  }
  return null;
}

async function resolveCleanAiProgram(
  rawAiName: string,
  scanCandidate: (candidate: string) => Promise<boolean>,
): Promise<string | null> {
  const candidate = detectKnownAiProgram(rawAiName);
  if (candidate === null) return null;
  if (candidate.toLowerCase() === rawAiName.trim().toLowerCase()) {
    return null;
  }
  return (await scanCandidate(candidate)) ? candidate : null;
}

function buildScanTargetLines(
  projectName: string,
  aiName: string,
): readonly ScanSourceLine[] {
  const lines: ScanSourceLine[] = [];
  if (projectName.length > 0) {
    lines.push({ location: PROJECT_LINE_LOCATION, text: projectName });
  }
  if (aiName.length > 0) {
    lines.push({ location: AI_LINE_LOCATION, text: aiName });
  }
  return lines;
}

function logDegraded(
  logger: Pick<ServerLogger, "warn"> | undefined,
  reason: string,
): void {
  logger?.warn("push_privacy_filter_degraded", { reason });
}

function passthroughResult(input: PushPrivacyFilterInput): PushPrivacyFilterResult {
  return {
    projectName: input.projectName,
    aiName: input.aiName,
    projectReplaced: false,
    aiReplaced: false,
  };
}

type ScanOutcome =
  | { readonly ok: true; readonly result: LeakScanResult }
  | { readonly ok: false; readonly reason: "scanner_exception" };

interface FilterRuntime {
  readonly scanner: PushLeakScanner;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly gitleaksBin: string;
  readonly privateConfigPath: string;
  readonly logger: Pick<ServerLogger, "warn"> | undefined;
  readonly cache: Map<string, CacheEntry>;
}

async function runScannerSafe(
  runtime: FilterRuntime,
  lines: readonly ScanSourceLine[],
): Promise<ScanOutcome> {
  try {
    const result = await runtime.scanner({
      lines,
      env: runtime.env,
      gitleaksBin: runtime.gitleaksBin,
      privateConfigPath: runtime.privateConfigPath,
    });
    return { ok: true, result };
  } catch (err: unknown) {
    const errorKind = err instanceof Error ? err.name : "non_error";
    runtime.logger?.warn("push_privacy_filter_degraded", {
      reason: "scanner_exception",
      errorKind,
    });
    return { ok: false, reason: "scanner_exception" };
  }
}

async function isProgramCandidateClean(
  runtime: FilterRuntime,
  candidate: string,
): Promise<boolean> {
  const outcome = await runScannerSafe(runtime, [
    { location: AI_LINE_LOCATION, text: candidate },
  ]);
  return outcome.ok && outcome.result.kind === "clean";
}

function neutralReplacedResult(locale: Locale): PushPrivacyFilterResult {
  return {
    projectName: t(locale, "common.neutral_project_name"),
    aiName: t(locale, "common.neutral_ai_name"),
    projectReplaced: true,
    aiReplaced: true,
  };
}

async function evaluateFilterHits(
  runtime: FilterRuntime,
  input: PushPrivacyFilterInput,
  signature: { readonly mtimeMs: number; readonly size: number },
): Promise<CacheEntry | null> {
  const cacheKey = buildCacheKey(
    input.projectName,
    input.aiName,
    runtime.privateConfigPath,
    signature,
  );
  const cached = runtime.cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const lines = buildScanTargetLines(input.projectName, input.aiName);
  if (lines.length === 0) {
    return { projectHit: false, aiHit: false, aiCleanProgram: null };
  }
  const outcome = await runScannerSafe(runtime, lines);
  if (!outcome.ok) return null;
  const result = outcome.result;
  if (result.kind === "missing_binary") {
    logDegraded(runtime.logger, "missing_binary");
    return null;
  }
  if (result.kind === "error") {
    logDegraded(runtime.logger, "scanner_error");
    return null;
  }
  const projectHit =
    result.kind === "leaks" &&
    result.findings.some((finding) => finding.location === PROJECT_LINE_LOCATION);
  const aiHit =
    result.kind === "leaks" &&
    result.findings.some((finding) => finding.location === AI_LINE_LOCATION);
  const aiCleanProgram = aiHit
    ? await resolveCleanAiProgram(input.aiName, (candidate) =>
        isProgramCandidateClean(runtime, candidate),
      )
    : null;
  const entry: CacheEntry = { projectHit, aiHit, aiCleanProgram };
  setBoundedCache(runtime.cache, cacheKey, entry);
  return entry;
}

export function createPushPrivacyFilter(
  options: PushPrivacyFilterOptions = {},
): PushPrivacyFilter {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const runtime: FilterRuntime = {
    scanner: options.scanLines ?? defaultScanLines,
    env,
    gitleaksBin: options.gitleaksBin ?? DEFAULT_GITLEAKS_BIN,
    privateConfigPath:
      options.privateConfigPath ?? resolvePrivateConfigPath(env, homeDir),
    logger: options.logger,
    cache: new Map<string, CacheEntry>(),
  };

  return {
    async filter(input: PushPrivacyFilterInput): Promise<PushPrivacyFilterResult> {
      const locale: Locale = input.locale ?? "zh-CN";
      const signature = await readConfigSignature(runtime.privateConfigPath);
      if (signature.kind === "missing") {
        logDegraded(runtime.logger, "private_config_missing");
        return passthroughResult(input);
      }
      if (signature.kind === "unreadable") {
        logDegraded(runtime.logger, "private_config_unreadable");
        return neutralReplacedResult(locale);
      }
      const hits = await evaluateFilterHits(runtime, input, signature);
      if (hits === null) {
        return neutralReplacedResult(locale);
      }
      return {
        projectName: hits.projectHit
          ? t(locale, "common.neutral_project_name")
          : input.projectName,
        aiName: hits.aiHit
          ? (hits.aiCleanProgram ?? t(locale, "common.neutral_ai_name"))
          : input.aiName,
        projectReplaced: hits.projectHit,
        aiReplaced: hits.aiHit,
      };
    },
  };
}
