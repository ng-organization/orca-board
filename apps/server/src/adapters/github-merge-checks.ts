import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { classifyGhFailure, isGhResourceNotFound } from "./github-cli-rules.ts";

export interface FailedCheck {
  readonly name: string;
  readonly conclusion: string;
  readonly url?: string;
}

export type ClassifiedGhFailure =
  | { readonly transient: true; readonly kind: "transient_unavailable"; readonly message: string }
  | {
      readonly transient: false;
      readonly kind: "not_logged_in" | "no_access" | "not_found" | "failed";
      readonly message: string;
    };

const STRONG_CHECK_RUN_FAILURES: ReadonlySet<string> = new Set([
  "FAILURE",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "ERROR",
]);
const STRONG_STATUS_CONTEXT_FAILURES: ReadonlySet<string> = new Set(["FAILURE", "ERROR"]);

const HTML_ERROR_PATTERNS: readonly RegExp[] = [/^\s*</u, /<html\b/iu, /<!doctype\s+html\b/iu, /invalid character '<'/iu];
const TRANSIENT_ERROR_PATTERNS: readonly RegExp[] = [
  /\bHTTP 5\d{2}\b/iu,
  /\b500 Internal Server Error\b/iu,
  /\b502 Bad Gateway\b/iu,
  /\b503 Service Unavailable\b/iu,
  /\b504 Gateway Timeout\b/iu,
  /\bHTTP 429\b/iu,
  /\bsecondary rate limit\b/iu,
  /\brate limit\b/iu,
  /\babuse detection\b/iu,
  /\bECONNRESET\b/iu,
  /\bETIMEDOUT\b/iu,
  /\bEAI_AGAIN\b/iu,
  /\bENOTFOUND\b/iu,
  /\bsocket hang up\b/iu,
  /\bconnection reset\b/iu,
  /\bTLS handshake timeout\b/iu,
  /\bnetwork error\b/iu,
  /\btimeout\b/iu,
  /\bEOF\b/u,
  /\btemporarily unavailable\b/iu,
];
const HEAD_MISMATCH_PATTERNS: readonly RegExp[] = [
  /head branch was modified/iu,
  /expected head oid/iu,
  /head commit.*(?:changed|modified|mismatch)/iu,
  /does not match.*head/iu,
  /--match-head-commit/iu,
];
const NOT_FOUND_PATTERNS: readonly RegExp[] = [/\bHTTP 404\b/iu, /\bRepository not found\b/iu, /Could not resolve to a Repository\b/iu];
const NO_ACCESS_PATTERNS: readonly RegExp[] = [/\bHTTP 403\b/iu, /\bResource not accessible\b/iu, /\bneeds the "[^"]+" scope\b/iu];

const CheckRunNodeSchema = z.object({
  __typename: z.literal("CheckRun"),
  name: z.string(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  detailsUrl: z.string().nullish(),
});
const StatusContextNodeSchema = z.object({
  __typename: z.literal("StatusContext"),
  context: z.string(),
  state: z.string(),
  targetUrl: z.string().nullish(),
});
const RollupNodeSchema = z.union([CheckRunNodeSchema, StatusContextNodeSchema]);
const RollupSchema = z.object({
  state: z.string().nullish(),
  contexts: z.object({ nodes: z.array(z.unknown()).nullish() }).nullish(),
});
const GhPrChecksRowSchema = z.object({
  name: z.string(),
  state: z.string().nullish(),
  bucket: z.string().nullish(),
  link: z.string().nullish(),
});

function nonEmpty(text: string, fallback: string): string {
  return text.length > 0 ? text : fallback;
}

function makeFailedCheck(name: string, conclusion: string, url: string | null | undefined): FailedCheck {
  return typeof url === "string" && url.length > 0 ? { name, conclusion, url } : { name, conclusion };
}

function collectRollupFailure(rawNode: unknown, strong: FailedCheck[], cancelled: FailedCheck[]): void {
  const parsed = RollupNodeSchema.safeParse(rawNode);
  if (!parsed.success) return;
  const node = parsed.data;
  if (node.__typename === "CheckRun") {
    const conclusion = (node.conclusion ?? "").toUpperCase();
    if (STRONG_CHECK_RUN_FAILURES.has(conclusion)) strong.push(makeFailedCheck(node.name, conclusion, node.detailsUrl));
    else if (conclusion === "CANCELLED") cancelled.push(makeFailedCheck(node.name, conclusion, node.detailsUrl));
    return;
  }
  const state = node.state.toUpperCase();
  if (STRONG_STATUS_CONTEXT_FAILURES.has(state)) strong.push(makeFailedCheck(node.context, state, node.targetUrl));
  else if (state === "CANCELLED") cancelled.push(makeFailedCheck(node.context, state, node.targetUrl));
}

function collectChecksRowFailure(rawRow: unknown, strong: FailedCheck[], cancelled: FailedCheck[]): void {
  const parsed = GhPrChecksRowSchema.safeParse(rawRow);
  if (!parsed.success) return;
  const row = parsed.data;
  const state = (row.state ?? "").toUpperCase();
  const bucket = (row.bucket ?? "").toLowerCase();
  if (bucket === "fail" || STRONG_CHECK_RUN_FAILURES.has(state)) {
    strong.push(makeFailedCheck(row.name, nonEmpty(state, "FAILURE"), row.link));
  } else if (bucket === "cancel" || state === "CANCELLED") {
    cancelled.push(makeFailedCheck(row.name, "CANCELLED", row.link));
  }
}

export function extractFailedChecks(input: unknown): FailedCheck[] {
  const nodes = Array.isArray(input)
    ? input
    : (() => {
        const rollup = RollupSchema.safeParse(input);
        return rollup.success ? (rollup.data.contexts?.nodes ?? []) : [];
      })();
  const strong: FailedCheck[] = [];
  const cancelled: FailedCheck[] = [];
  for (const node of nodes) {
    if (typeof node === "object" && node !== null && "__typename" in node) {
      collectRollupFailure(node, strong, cancelled);
    } else {
      collectChecksRowFailure(node, strong, cancelled);
    }
  }
  return strong.length > 0 ? strong : cancelled;
}

export function parseGhPrChecksJson(stdout: string): FailedCheck[] | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0 || isHtmlOrNonJsonError(trimmed)) return null;
  try {
    return extractFailedChecks(parseJson(trimmed, z.array(z.unknown())));
  } catch (err: unknown) {
    if (err instanceof SyntaxError || err instanceof z.ZodError) return null;
    throw err;
  }
}

export function isHtmlOrNonJsonError(text: string): boolean {
  return HTML_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

export function isHeadMismatchError(text: string): boolean {
  return HEAD_MISMATCH_PATTERNS.some((pattern) => pattern.test(text));
}

function classifyDeterministicFailure(
  exitCode: number | null,
  combined: string,
): ClassifiedGhFailure | null {
  const ghReason = classifyGhFailure(exitCode, combined);
  if (ghReason === "not_logged_in") {
    return { transient: false, kind: "not_logged_in", message: nonEmpty(combined, "GitHub authentication required (401)") };
  }
  if (isGhResourceNotFound(combined) || NOT_FOUND_PATTERNS.some((p) => p.test(combined))) {
    return { transient: false, kind: "not_found", message: nonEmpty(combined, "GitHub repository or pull request not found (404)") };
  }
  if (NO_ACCESS_PATTERNS.some((p) => p.test(combined)) || ghReason === "no_access") {
    return { transient: false, kind: "no_access", message: nonEmpty(combined, "GitHub access denied (403)") };
  }
  return null;
}

export function classifyInspectGhFailure(params: {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnErrorCode?: string;
}): ClassifiedGhFailure {
  const combined = [params.stderr.trim(), params.stdout.trim()].filter((part) => part.length > 0).join("\n");
  if (params.timedOut) {
    return { transient: true, kind: "transient_unavailable", message: nonEmpty(combined, "gh api graphql timed out") };
  }
  if (params.spawnErrorCode === "ENOENT") {
    return { transient: false, kind: "failed", message: nonEmpty(combined, "gh command not found") };
  }
  if (isHtmlOrNonJsonError(params.stderr) || isHtmlOrNonJsonError(params.stdout)) {
    return { transient: true, kind: "transient_unavailable", message: nonEmpty(combined, "GitHub returned HTML instead of JSON") };
  }
  if (TRANSIENT_ERROR_PATTERNS.some((p) => p.test(combined))) {
    return { transient: true, kind: "transient_unavailable", message: nonEmpty(combined, "GitHub temporarily unavailable") };
  }
  const deterministic = classifyDeterministicFailure(params.exitCode, combined);
  if (deterministic !== null) return deterministic;
  if (params.spawnErrorCode !== undefined) {
    return { transient: true, kind: "transient_unavailable", message: nonEmpty(combined, `gh spawn error: ${params.spawnErrorCode}`) };
  }
  return { transient: false, kind: "failed", message: nonEmpty(combined, `gh api graphql exited with code ${String(params.exitCode)}`) };
}

export { RollupSchema };
