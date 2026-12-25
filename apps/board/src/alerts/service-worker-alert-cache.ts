import {
  AgentIdSchema,
  AlertSeveritySchema,
  CONTRACT_VERSION,
  QuestionIdSchema,
  parseAlertNavigationUrl,
  parseJson,
  type AlertNavigationTarget,
} from "@orca-board/contract";
import { z } from "zod";
import { reportBackgroundFailure } from "../shared/errors/report-background-failure.ts";

export const BOARD_SERVICE_WORKER_VERSION = `sw-${CONTRACT_VERSION}`;
export const LEGACY_SERVICE_WORKER_VERSION = "legacy";
export const UNSUPPORTED_SERVICE_WORKER_VERSION = "unsupported";
export const ALERT_OVERVIEW_QUERY_PARAM = "alert_overview";

const ALERT_STATE_CACHE_NAME = "orca-board-alerts:v1";
const ALERT_CLICK_PICKUP_TTL_MS = 60_000;
const STANDALONE_ENTRY_PATH = "/__orca_alerts__/standalone";
const UNSENT_DRAFT_ENTRY_PATH = "/__orca_alerts__/unsent-draft";
const PENDING_CLICK_ENTRY_PATH = "/__orca_alerts__/pending-click";
const JSON_HEADERS = { "content-type": "application/json" } as const;

export const SwClientControlMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("orca:get-sw-version") }),
  z.object({ type: z.literal("orca:standalone-mode"), standalone: z.boolean() }),
  z.object({ type: z.literal("orca:unsent-draft"), hasUnsentDraft: z.boolean() }),
]);

export type SwClientControlMessage = z.infer<typeof SwClientControlMessageSchema>;

export const SwVersionReplyMessageSchema = z.object({
  type: z.literal("orca:sw-version"),
  swVersion: z.string().trim().min(1),
});

export type SwVersionReplyMessage = z.infer<typeof SwVersionReplyMessageSchema>;

const StoredStandaloneSchema = z.object({ standalone: z.boolean() });
const StoredUnsentDraftSchema = z.object({ hasUnsentDraft: z.boolean() });
const StoredPendingClickSchema = z.object({
  clickId: z.string().min(1),
  url: z.string().min(1),
  agentId: AgentIdSchema,
  focus: AlertSeveritySchema,
  questionId: QuestionIdSchema.nullable(),
  clickedAtMs: z.number(),
});

export interface SwAlertFlags {
  readonly standalone: boolean;
  readonly hasUnsentDraft: boolean;
}

export interface PendingAlertClickRecord {
  readonly clickId: string;
  readonly target: AlertNavigationTarget;
  readonly clickedAtMs: number;
}

export interface SwStateWriteQueue {
  enqueue(task: () => Promise<void>): Promise<void>;
  flush(): Promise<void>;
}

type CacheResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

let nextClickSerial = 0;

export function createAlertClickId(): string {
  nextClickSerial += 1;
  return `click-${Date.now().toString(36)}-${String(nextClickSerial)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function buildNavigateOption(
  safeUrl: string,
  origin: string,
  flags: SwAlertFlags,
): { readonly navigate?: string } {
  if (!flags.standalone || flags.hasUnsentDraft) return {};
  return { navigate: new URL(safeUrl, origin).href };
}

export function buildOverviewAlertNavigateUrl(): string {
  return `/?${ALERT_OVERVIEW_QUERY_PARAM}=1`;
}

export function isOverviewAlertSearch(search: string): boolean {
  return new URLSearchParams(search).has(ALERT_OVERVIEW_QUERY_PARAM);
}

export function createSwStateWriteQueue(): SwStateWriteQueue {
  let chain: Promise<void> = Promise.resolve();
  return {
    enqueue(task) {
      const next = chain.then(task, task);
      chain = next
        .then(() => ({ ok: true as const }))
        .catch((err: unknown) => ({ ok: false as const, reason: formatCacheReason(err) }))
        .then(() => undefined);
      return next;
    },
    flush: () => chain,
  };
}

export function buildSwVersionQueryMessage(): SwClientControlMessage {
  return { type: "orca:get-sw-version" };
}

export function buildSwVersionReplyMessage(swVersion: string): SwVersionReplyMessage {
  return { type: "orca:sw-version", swVersion };
}

export function buildSwStandaloneMessage(standalone: boolean): SwClientControlMessage {
  return { type: "orca:standalone-mode", standalone };
}

export function buildSwUnsentDraftMessage(hasUnsentDraft: boolean): SwClientControlMessage {
  return { type: "orca:unsent-draft", hasUnsentDraft };
}

function formatCacheReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isUsableCacheStorage(caches: unknown): caches is CacheStorage {
  return (
    typeof caches === "object" &&
    caches !== null &&
    typeof Reflect.get(caches, "open") === "function"
  );
}

async function hasAlertStateBucket(caches: CacheStorage): Promise<boolean> {
  if (typeof caches.has !== "function") return true;
  return caches.has(ALERT_STATE_CACHE_NAME);
}

function buildEntryUrl(origin: string, path: string): string {
  return new URL(path, origin).toString();
}

async function writeJsonCacheEntry(
  caches: CacheStorage | undefined,
  origin: string,
  path: string,
  payload: unknown,
): Promise<CacheResult<true>> {
  if (!isUsableCacheStorage(caches)) {
    return { ok: false, reason: "caches_unavailable" };
  }
  try {
    const cache = await caches.open(ALERT_STATE_CACHE_NAME);
    const response = new Response(JSON.stringify(payload), { headers: JSON_HEADERS });
    await cache.put(buildEntryUrl(origin, path), response);
    return { ok: true, value: true };
  } catch (err: unknown) {
    return { ok: false, reason: formatCacheReason(err) };
  }
}

async function readJsonTextFromCache(cache: Cache, origin: string, path: string): Promise<string | null> {
  const matched = await cache.match(buildEntryUrl(origin, path));
  return matched === undefined ? null : matched.text();
}

async function tryReadSwAlertFlags(caches: CacheStorage, origin: string): Promise<CacheResult<SwAlertFlags>> {
  try {
    if (!(await hasAlertStateBucket(caches))) {
      return { ok: true, value: { standalone: false, hasUnsentDraft: false } };
    }
    const cache = await caches.open(ALERT_STATE_CACHE_NAME);
    const [standaloneRaw, draftRaw] = await Promise.all([
      readJsonTextFromCache(cache, origin, STANDALONE_ENTRY_PATH),
      readJsonTextFromCache(cache, origin, UNSENT_DRAFT_ENTRY_PATH),
    ]);
    const standalone = standaloneRaw !== null ? parseJson(standaloneRaw, StoredStandaloneSchema).standalone : false;
    const hasUnsentDraft = draftRaw !== null ? parseJson(draftRaw, StoredUnsentDraftSchema).hasUnsentDraft : false;
    return { ok: true, value: { standalone, hasUnsentDraft } };
  } catch (err: unknown) {
    return { ok: false, reason: formatCacheReason(err) };
  }
}

export async function readSwAlertFlags(
  caches: CacheStorage | undefined,
  origin: string,
): Promise<SwAlertFlags> {
  if (!isUsableCacheStorage(caches)) return { standalone: false, hasUnsentDraft: false };
  const outcome = await tryReadSwAlertFlags(caches, origin);
  return outcome.ok ? outcome.value : { standalone: false, hasUnsentDraft: false };
}

export async function writeSwStandaloneFlag(
  caches: CacheStorage | undefined,
  origin: string,
  standalone: boolean,
): Promise<void> {
  await writeJsonCacheEntry(caches, origin, STANDALONE_ENTRY_PATH, { standalone });
}

export async function writeSwUnsentDraftFlag(
  caches: CacheStorage | undefined,
  origin: string,
  hasUnsentDraft: boolean,
): Promise<void> {
  await writeJsonCacheEntry(caches, origin, UNSENT_DRAFT_ENTRY_PATH, { hasUnsentDraft });
}

export async function writePendingAlertClick(params: {
  readonly caches: CacheStorage | undefined;
  readonly origin: string;
  readonly clickId: string;
  readonly safeUrl: string;
  readonly target: AlertNavigationTarget;
  readonly clickedAtMs: number;
}): Promise<void> {
  const fullUrl = new URL(params.safeUrl, params.origin).href;
  await writeJsonCacheEntry(params.caches, params.origin, PENDING_CLICK_ENTRY_PATH, {
    clickId: params.clickId,
    url: fullUrl,
    agentId: params.target.agentId,
    focus: params.target.focus,
    questionId: params.target.questionId,
    clickedAtMs: params.clickedAtMs,
  });
}

function parseStrictSameOrigin(rawUrl: string, expectedOrigin: string): CacheResult<boolean> {
  try {
    return { ok: true, value: new URL(rawUrl).origin === new URL(expectedOrigin).origin };
  } catch (err: unknown) {
    return { ok: false, reason: formatCacheReason(err) };
  }
}

function parseStoredPendingClick(
  rawText: string,
  expectedOrigin: string,
  nowMs: number,
): CacheResult<PendingAlertClickRecord | null> {
  try {
    const stored = parseJson(rawText, StoredPendingClickSchema);
    const ageMs = nowMs - stored.clickedAtMs;
    if (!Number.isFinite(ageMs) || ageMs > ALERT_CLICK_PICKUP_TTL_MS) return { ok: true, value: null };
    const sameOrigin = parseStrictSameOrigin(stored.url, expectedOrigin);
    if (!sameOrigin.ok || !sameOrigin.value) return { ok: true, value: null };
    const parsedTarget = parseAlertNavigationUrl(stored.url, expectedOrigin);
    if (
      parsedTarget === null ||
      parsedTarget.agentId !== stored.agentId ||
      parsedTarget.focus !== stored.focus ||
      parsedTarget.questionId !== stored.questionId
    ) {
      return { ok: true, value: null };
    }
    return { ok: true, value: { clickId: stored.clickId, target: parsedTarget, clickedAtMs: stored.clickedAtMs } };
  } catch (err: unknown) {
    return { ok: false, reason: formatCacheReason(err) };
  }
}

let pendingClickQueue: Promise<void> = Promise.resolve();

function enqueuePendingClickOp<T>(task: () => Promise<T>): Promise<T> {
  const result = pendingClickQueue.then(task, task);
  pendingClickQueue = result
    .then(() => ({ ok: true as const }))
    .catch((err: unknown) => ({ ok: false as const, reason: formatCacheReason(err) }))
    .then(() => undefined);
  return result;
}

async function tryConsumeFromCache(
  caches: CacheStorage,
  expectedOrigin: string,
  nowMs: number,
): Promise<CacheResult<PendingAlertClickRecord | null>> {
  try {
    if (!(await hasAlertStateBucket(caches))) return { ok: true, value: null };
    const cache = await caches.open(ALERT_STATE_CACHE_NAME);
    const entryUrl = buildEntryUrl(expectedOrigin, PENDING_CLICK_ENTRY_PATH);
    const matched = await cache.match(entryUrl);
    if (matched === undefined) return { ok: true, value: null };
    await cache.delete(entryUrl);
    return parseStoredPendingClick(await matched.text(), expectedOrigin, nowMs);
  } catch (err: unknown) {
    return { ok: false, reason: formatCacheReason(err) };
  }
}

export function consumePendingAlertClick(
  caches: CacheStorage | undefined,
  expectedOrigin: string,
  nowMs: number = Date.now(),
): Promise<PendingAlertClickRecord | null> {
  return enqueuePendingClickOp(async () => {
    if (!isUsableCacheStorage(caches)) return null;
    const outcome = await tryConsumeFromCache(caches, expectedOrigin, nowMs);
    if (!outcome.ok) {
      reportBackgroundFailure("alert_click_pickup", null, "cache_error");
      return null;
    }
    return outcome.value;
  });
}

async function tryClearFromCache(caches: CacheStorage, expectedOrigin: string): Promise<CacheResult<boolean>> {
  try {
    if (!(await hasAlertStateBucket(caches))) return { ok: true, value: false };
    const cache = await caches.open(ALERT_STATE_CACHE_NAME);
    return { ok: true, value: await cache.delete(buildEntryUrl(expectedOrigin, PENDING_CLICK_ENTRY_PATH)) };
  } catch (err: unknown) {
    return { ok: false, reason: formatCacheReason(err) };
  }
}

export function clearPendingAlertClick(
  caches: CacheStorage | undefined,
  expectedOrigin: string,
): Promise<void> {
  return enqueuePendingClickOp(async () => {
    if (!isUsableCacheStorage(caches)) return;
    const outcome = await tryClearFromCache(caches, expectedOrigin);
    if (!outcome.ok) {
      reportBackgroundFailure("alert_click_clear", null, "cache_error");
    }
  });
}
