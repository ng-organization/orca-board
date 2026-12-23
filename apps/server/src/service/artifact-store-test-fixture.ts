import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { inspect } from "node:util";
import { z } from "zod";
import type { ServerLogger } from "../adapters/logger.ts";
import { PLACED_AT, PROJECT_ID, openArtifactRepo, type ArtifactRecord, type ArtifactRepo } from "../adapters/sqlite/artifacts-test-fixture.ts";
import { importByPath } from "../adapters/sqlite/sqlite-migration-parts-test-fixture.ts";

const STORE_MODULE_PATH = join(import.meta.dirname, "artifact-store.ts");
const DAY_MS = 86_400_000;

type MaybePromise<T> = T | Promise<T>;
type RecordFile = ArtifactRecord["files"][number];
type DraftFile = Omit<RecordFile, "sizeBytes" | "sha256"> & { readonly content: AsyncIterable<Uint8Array> };
export type ArtifactDraft = Omit<ArtifactRecord, "id" | "placedAt" | "files" | "cleared"> & { readonly files: readonly DraftFile[] };

export interface Reservation {
  release(): unknown;
}

type ReserveResult =
  | { readonly ok: true; readonly reservation: Reservation }
  | { readonly ok: false; readonly usedBytes: number; readonly maxTotalBytes: number };

type OpenFileResult =
  | { readonly status: "ok"; readonly record: ArtifactRecord; readonly file: RecordFile; readonly content: Readable }
  | { readonly status: "expired" | "deleted"; readonly clearedAt: string }
  | { readonly status: "missing" | "not_found" };

/** Only what the tests call; every result is awaited, so a method may be synchronous or not. */
export interface ArtifactStoreUnderTest {
  reserve(bytes: number): MaybePromise<ReserveResult>;
  add(reservation: Reservation, draft: ArtifactDraft): Promise<{ readonly record: ArtifactRecord; readonly alreadyPlaced: boolean }>;
  openFile(id: string, index: number): MaybePromise<OpenFileResult>;
  get(id: string): MaybePromise<ArtifactRecord | null>;
  list(filter: { readonly projectId: string; readonly issue?: number }): MaybePromise<readonly ArtifactRecord[]>;
  remove(id: string): MaybePromise<"removed" | "already_cleared" | "not_found">;
  clearExpired(): unknown;
  clearOrphans(): unknown;
}

interface StoreOptions {
  readonly rootDir: string;
  readonly repo: ArtifactRepo;
  readonly limits: { readonly maxTotalBytes: number; readonly retentionDays: number };
  readonly now: () => Date;
  readonly logger: ServerLogger;
}

const StoreModuleSchema = z.object({
  ArtifactStore: z.custom<new (options: StoreOptions) => ArtifactStoreUnderTest>((value) => typeof value === "function", "expected a class"),
});

export interface HarnessOptions {
  readonly maxTotalBytes?: number;
  readonly retentionDays?: number;
  /** Puts a layer around the real repository, to stop or interfere at one of its calls. */
  readonly wrap?: (repo: ArtifactRepo) => Partial<ArtifactRepo>;
  /** Existing folder to work in; its `artifacts` folder and its database are reused. */
  readonly workDir?: string;
}

export interface StoreHarness {
  readonly store: ArtifactStoreUnderTest;
  /** The repository itself, without the layer from `wrap`. */
  readonly repo: ArtifactRepo;
  readonly workDir: string;
  readonly rootDir: string;
  /** Everything written to the log so far, errors spelled out. */
  readonly logText: () => string;
  readonly advanceDays: (days: number) => void;
  close(): void;
}

function createRecordingLogger(entries: unknown[]): ServerLogger {
  const record = (...entry: readonly unknown[]): void => { entries.push(entry); };
  return {
    operation: record, usage: record, debug: record, info: record, warn: record, error: record,
    registerRemoteMachines: () => undefined, getDroppedCount: () => 0,
  };
}

function layerRepo(repo: ArtifactRepo, wrap: HarnessOptions["wrap"]): ArtifactRepo {
  return {
    insert: (record) => repo.insert(record),
    get: (id) => repo.get(id),
    list: (filter) => repo.list(filter),
    markCleared: (id, cleared) => repo.markCleared(id, cleared),
    listPlacedBefore: (time) => repo.listPlacedBefore(time),
    sumLiveBytes: () => repo.sumLiveBytes(),
    ...wrap?.(repo),
  };
}

const openDbs = new Set<DatabaseSync>();

/** Closes every database the harnesses of this file opened; their folders go with the test run's own temp folder. */
export function closeHarnesses(): void {
  for (const db of openDbs) db.close();
  openDbs.clear();
}

/** A store on a real folder and a real database file. The `artifacts` folder itself is left for the store to make. */
export async function createStoreHarness(options: HarnessOptions = {}): Promise<StoreHarness> {
  const { ArtifactStore } = StoreModuleSchema.parse({ ...(await importByPath(STORE_MODULE_PATH)) });
  const workDir = options.workDir ?? mkdtempSync(join(tmpdir(), "orca-artifacts-"));
  const rootDir = join(workDir, "artifacts");
  const { db, repo } = await openArtifactRepo(join(workDir, "board.sqlite"));
  openDbs.add(db);
  const entries: unknown[] = [];
  let nowMs = Date.parse(PLACED_AT);
  const store = new ArtifactStore({
    rootDir, repo: layerRepo(repo, options.wrap), now: () => new Date(nowMs), logger: createRecordingLogger(entries),
    limits: { maxTotalBytes: options.maxTotalBytes ?? 100_000, retentionDays: options.retentionDays ?? 30 },
  });
  return {
    store, repo, workDir, rootDir,
    logText: () => (entries.length === 0 ? "" : inspect(entries, { depth: 10, maxStringLength: null, maxArrayLength: null })),
    advanceDays: (days) => { nowMs += Math.round(days * DAY_MS); },
    close: () => { if (openDbs.delete(db)) db.close(); },
  };
}

/** Sent in two pieces, so that counting or hashing only the first or the last piece shows. */
export async function* contentOf(body: string): AsyncGenerator<Uint8Array> {
  const bytes = Buffer.from(body, "utf8");
  const middle = Math.floor(bytes.length / 2);
  for (const piece of [bytes.subarray(0, middle), bytes.subarray(middle)]) {
    await Promise.resolve();
    yield piece;
  }
}

/** Sends `body`, then breaks off with `error`, like an upload whose connection drops. */
export async function* brokenContent(body: string, error: Error): AsyncGenerator<Uint8Array> {
  yield* contentOf(body);
  throw error;
}

export function draftFile(body: string, overrides: Partial<DraftFile> = {}): DraftFile {
  return { originalName: "one.png", mimeType: "image/png", width: 1290, height: 2796, content: contentOf(body), ...overrides };
}

export function draftOf(bodies: readonly string[], overrides: Partial<ArtifactDraft> = {}): ArtifactDraft {
  return {
    projectId: PROJECT_ID, issue: 1205, title: "Sample", note: null, kind: "images",
    placedBy: { kind: "work_group", id: "m1:wg-1205-a1b2c3" }, placedByAgentId: "m1:agent-1",
    files: bodies.map((body) => draftFile(body)), ...overrides,
  };
}

export async function reserveOrThrow(store: ArtifactStoreUnderTest, bytes: number): Promise<Reservation> {
  const reserved = await store.reserve(bytes);
  if (!reserved.ok) throw new Error(`no room for ${String(bytes)} bytes: ${JSON.stringify(reserved)}`);
  return reserved.reservation;
}

/** Reserves and places in one go, the way a request does. */
export async function place(store: ArtifactStoreUnderTest, draft: ArtifactDraft, bytes = 1_000): ReturnType<ArtifactStoreUnderTest["add"]> {
  return store.add(await reserveOrThrow(store, bytes), draft);
}

/** Largest reservation the store grants right now, found by asking for too much. */
export async function readUsage(store: ArtifactStoreUnderTest): Promise<{ readonly usedBytes: number; readonly maxTotalBytes: number }> {
  const refused = await store.reserve(Number.MAX_SAFE_INTEGER);
  if (refused.ok) throw new Error("the store granted more than any limit");
  return { usedBytes: refused.usedBytes, maxTotalBytes: refused.maxTotalBytes };
}

/** What opening a file gives: its text when it opens, the reason otherwise. */
export async function readFileText(store: ArtifactStoreUnderTest, id: string, index = 1): Promise<string> {
  const opened = await store.openFile(id, index);
  return opened.status === "ok" ? await text(opened.content) : `<${opened.status}>`;
}

/** Every path below the store's folder except the staging folder itself, which may stay. */
export function listDisk(rootDir: string): readonly string[] {
  if (!existsSync(rootDir)) return [];
  return readdirSync(rootDir, { recursive: true, encoding: "utf8" }).filter((path) => path !== ".incoming").toSorted();
}

/** Paths the store keeps for these records: a folder each, with its files numbered from 1. */
export function pathsOf(...records: readonly ArtifactRecord[]): readonly string[] {
  return records.flatMap((record) => [record.id, ...Array.from(record.files.keys(), (index) => `${record.id}/${String(index + 1)}`)]).toSorted();
}

/** Lays out a finished folder by hand, as it is between the rename and the record. */
export function layOutFolder(rootDir: string, id: string, bodies: readonly string[]): void {
  mkdirSync(join(rootDir, id), { recursive: true, mode: 0o700 });
  for (const [index, body] of bodies.entries()) writeFileSync(join(rootDir, id, String(index + 1)), body, { mode: 0o600 });
}

export function sha256Of(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}
