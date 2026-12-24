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
];
const NOT_FOUND_PATTERNS: readonly RegExp[] = [/\bHTTP 404\b/iu, /\bRepository not found\b/iu, /Could not resolve to a Repository\b/iu];
const NO_ACCESS_PATTERNS: readonly RegExp[] = [/\bHTTP 403\b/iu, /\bResource not accessible\b/iu, /\bneeds the "[^"]+" scope\b/iu];

const CheckRunNodeSchema = z.object({
  __typename: z.literal("CheckRun"),
  name: z.string(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  detailsUrl: z.string().nullish(),
  startedAt: z.string().nullish(),
  checkSuite: z
    .object({ workflowRun: z.object({ event: z.string().nullish(), workflow: z.object({ name: z.string().nullish() }).nullish() }).nullish() })
    .nullish(),
  isRequired: z.boolean().nullish(),
});
const StatusContextNodeSchema = z.object({
  __typename: z.literal("StatusContext"),
  context: z.string(),
  state: z.string(),
  targetUrl: z.string().nullish(),
  isRequired: z.boolean().nullish(),
});
const RollupNodeSchema = z.union([CheckRunNodeSchema, StatusContextNodeSchema]);
const RollupSchema = z.object({
  state: z.string().nullish(),
  contexts: z
    .object({ pageInfo: z.object({ hasNextPage: z.boolean() }).nullish(), nodes: z.array(z.unknown()).nullish() })
    .nullish(),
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

type RollupNode = z.infer<typeof RollupNodeSchema>;

/** A run that has not started yet is the newest one. */
function startOrder(node: RollupNode): number {
  const startedAt = node.__typename === "CheckRun" ? Date.parse(node.startedAt ?? "") : Number.NaN;
  return Number.isNaN(startedAt) ? Number.POSITIVE_INFINITY : startedAt;
}

function runKey(node: RollupNode): string {
  if (node.__typename !== "CheckRun") return JSON.stringify(["status", node.context]);
  const run = node.checkSuite?.workflowRun;
  return JSON.stringify(["run", node.name, run?.workflow?.name ?? "", run?.event ?? ""]);
}

/**
 * GitHub returns every run made for the head commit. Only the latest run of the same check, workflow and
 * trigger counts (as `gh pr checks` does), so an old failure does not outlive a newer run.
 */
function latestRollupNodes(rawNodes: readonly unknown[]): RollupNode[] {
  const latest = new Map<string, RollupNode[]>();
  for (const rawNode of rawNodes) {
    const parsed = RollupNodeSchema.safeParse(rawNode);
    if (!parsed.success) continue;
    const key = runKey(parsed.data);
    const kept = latest.get(key);
    const order = startOrder(parsed.data);
    const keptOrder = kept?.[0] === undefined ? Number.NEGATIVE_INFINITY : startOrder(kept[0]);
    if (order > keptOrder) latest.set(key, [parsed.data]);
    else if (order === keptOrder) kept?.push(parsed.data);
  }
  return [...latest.values()].flat();
}

function collectRollupFailure(node: RollupNode, strong: FailedCheck[], cancelled: FailedCheck[]): void {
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
  const isRollupNode = (node: unknown): boolean => typeof node === "object" && node !== null && "__typename" in node;
  for (const node of latestRollupNodes(nodes.filter(isRollupNode))) collectRollupFailure(node, strong, cancelled);
  for (const row of nodes.filter((node) => !isRollupNode(node))) collectChecksRowFailure(row, strong, cancelled);
  return strong.length > 0 ? strong : cancelled;
}

export interface CheckResult extends FailedCheck {
  /** `pending` also covers reruns and cancellations: neither red nor passed. */
  readonly outcome: "red" | "green" | "pending";
  readonly required: boolean;
}

const PASSED_STATES: ReadonlySet<string> = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

function readRollupNode(node: RollupNode): CheckResult {
  const run = node.__typename === "CheckRun";
  const conclusion = nonEmpty((run ? (node.conclusion ?? node.status ?? "") : node.state).toUpperCase(), "PENDING");
  const failures = run ? STRONG_CHECK_RUN_FAILURES : STRONG_STATUS_CONTEXT_FAILURES;
  const outcome = failures.has(conclusion) ? "red" : PASSED_STATES.has(conclusion) ? "green" : "pending";
  const check = makeFailedCheck(run ? node.name : node.context, conclusion, run ? node.detailsUrl : node.targetUrl);
  return { ...check, outcome, required: node.isRequired === true };
}

const OUTCOME_RANK: Readonly<Record<CheckResult["outcome"], number>> = { green: 0, pending: 1, red: 2 };

/** One result per check name; among same-named entries any red wins, then any unfinished. */
function mergeByName(results: readonly (CheckResult | null)[]): CheckResult[] {
  const byName = new Map<string, CheckResult>();
  for (const result of results) {
    if (result === null) continue;
    const seen = byName.get(result.name);
    if (seen === undefined || OUTCOME_RANK[result.outcome] > OUTCOME_RANK[seen.outcome]) byName.set(result.name, result);
  }
  return [...byName.values()];
}

export function readCheckResults(nodes: readonly unknown[]): CheckResult[] {
  return mergeByName(latestRollupNodes(nodes).map(readRollupNode));
}

function readRequiredRow(rawRow: unknown): CheckResult | null {
  const parsed = GhPrChecksRowSchema.safeParse(rawRow);
  if (!parsed.success) return null;
  const bucket = (parsed.data.bucket ?? "").toLowerCase();
  const outcome = bucket === "fail" ? "red" : bucket === "pass" || bucket === "skipping" ? "green" : "pending";
  const conclusion = nonEmpty((parsed.data.state ?? "").toUpperCase(), "PENDING");
  return { ...makeFailedCheck(parsed.data.name, conclusion, parsed.data.link), outcome, required: true };
}

/** Rows of `gh pr checks --required`. */
export function parseRequiredChecksJson(stdout: string): CheckResult[] | null {
  const rows = parseJsonRows(stdout);
  return rows === null ? null : mergeByName(rows.map(readRequiredRow));
}

function parseJsonRows(stdout: string): unknown[] | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0 || isHtmlOrNonJsonError(trimmed)) return null;
  try {
    return parseJson(trimmed, z.array(z.unknown()));
  } catch (err: unknown) {
    if (err instanceof SyntaxError || err instanceof z.ZodError) return null;
    throw err;
  }
}

export function parseGhPrChecksJson(stdout: string): FailedCheck[] | null {
  const rows = parseJsonRows(stdout);
  return rows === null ? null : extractFailedChecks(rows);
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
  const stderrText = params.stderr.trim();
  if (params.timedOut) {
    return { transient: true, kind: "transient_unavailable", message: nonEmpty(stderrText, "gh api graphql timed out") };
  }
  if (params.spawnErrorCode === "ENOENT") {
    return { transient: false, kind: "failed", message: nonEmpty(stderrText, "gh command not found") };
  }
  if (isHtmlOrNonJsonError(params.stderr) || isHtmlOrNonJsonError(params.stdout)) {
    const htmlHint = nonEmpty(stderrText, params.stdout.trim().slice(0, 200));
    return { transient: true, kind: "transient_unavailable", message: nonEmpty(htmlHint, "GitHub returned HTML instead of JSON") };
  }
  if (TRANSIENT_ERROR_PATTERNS.some((p) => p.test(stderrText))) {
    return { transient: true, kind: "transient_unavailable", message: nonEmpty(stderrText, "GitHub temporarily unavailable") };
  }
  const deterministic = classifyDeterministicFailure(params.exitCode, stderrText);
  if (deterministic !== null) return deterministic;
  if (params.spawnErrorCode !== undefined) {
    return { transient: true, kind: "transient_unavailable", message: nonEmpty(stderrText, `gh spawn error: ${params.spawnErrorCode}`) };
  }
  return { transient: false, kind: "failed", message: nonEmpty(stderrText, `gh api graphql exited with code ${String(params.exitCode)}`) };
}

export { RollupSchema };
