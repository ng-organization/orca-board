import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  LocalProjectIdSchema,
  MachineCodeSchema,
  RemoteRepoProjectIdSchema,
  parseJson,
  type MachineCode,
  type ProjectSummary,
} from "@orca-board/contract";
import { z } from "zod";
import type { ServerLogger } from "./logger.ts";

export const PROJECT_RESOLUTION_CACHE_FILE_NAME = "project-resolution-cache.json";
const DEFAULT_MAX_CACHE_ENTRIES = 500;
const DEFAULT_MAX_ENTRY_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_TOUCH_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type PersistedProjectSummary = Extract<
  ProjectSummary,
  { readonly kind: "remote_repo" | "local" }
>;

interface StoredProjectResolutionEntry {
  readonly machineCode: MachineCode;
  readonly cwd: string;
  readonly project: PersistedProjectSummary;
  readonly normalizedRemote: string | null;
  readonly updatedAt: string;
}

interface UpsertProjectResolutionEntryInput {
  readonly machineCode: MachineCode;
  readonly cwd: string;
  readonly project: PersistedProjectSummary;
  readonly normalizedRemote: string | null;
  readonly updatedAt: string;
}

export interface ProjectResolutionCacheStore {
  listProjectResolutionCache(): readonly StoredProjectResolutionEntry[];
  upsertProjectResolutionCache(input: UpsertProjectResolutionEntryInput): void;
  deleteProjectResolutionCache(machineCode: MachineCode, cwd: string): void;
}

export interface FileProjectResolutionCacheOptions {
  readonly now?: () => number;
  readonly maxEntries?: number;
  readonly maxEntryAgeMs?: number;
  readonly touchIntervalMs?: number;
}

const RawEntrySchema = z.object({
  machineCode: MachineCodeSchema,
  cwd: z.string().min(1),
  projectId: z.string().min(1),
  projectKind: z.enum(["remote_repo", "local"]),
  projectName: z.string().min(1).max(200),
  normalizedRemote: z.string().nullable(),
  updatedAt: z.string().min(1),
});

const CacheFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(RawEntrySchema),
});

function extractErrorCode(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return "UNKNOWN";
}

function parseEntry(raw: z.infer<typeof RawEntrySchema>): StoredProjectResolutionEntry | null {
  if (raw.projectKind === "remote_repo") {
    const id = RemoteRepoProjectIdSchema.safeParse(raw.projectId);
    if (!id.success) return null;
    return {
      machineCode: raw.machineCode,
      cwd: raw.cwd,
      project: { kind: "remote_repo", id: id.data, machineCode: null, name: raw.projectName },
      normalizedRemote: raw.normalizedRemote,
      updatedAt: raw.updatedAt,
    };
  }
  const id = LocalProjectIdSchema.safeParse(raw.projectId);
  if (!id.success) return null;
  return {
    machineCode: raw.machineCode,
    cwd: raw.cwd,
    project: { kind: "local", id: id.data, machineCode: raw.machineCode, name: raw.projectName },
    normalizedRemote: raw.normalizedRemote,
    updatedAt: raw.updatedAt,
  };
}

function serializeEntry(entry: StoredProjectResolutionEntry): z.infer<typeof RawEntrySchema> {
  return {
    machineCode: entry.machineCode,
    cwd: entry.cwd,
    projectId: entry.project.id,
    projectKind: entry.project.kind,
    projectName: entry.project.name,
    normalizedRemote: entry.normalizedRemote,
    updatedAt: entry.updatedAt,
  };
}

function sameCachedContent(
  a: StoredProjectResolutionEntry | undefined,
  b: UpsertProjectResolutionEntryInput,
): boolean {
  return (
    a !== undefined &&
    a.project.kind === b.project.kind &&
    a.project.id === b.project.id &&
    a.project.machineCode === b.project.machineCode &&
    a.project.name === b.project.name &&
    a.normalizedRemote === b.normalizedRemote
  );
}

function pruneEntries(
  entries: Map<string, StoredProjectResolutionEntry>,
  nowMs: number,
  maxEntries: number,
  maxEntryAgeMs: number,
): boolean {
  let changed = false;
  const cutoffMs = nowMs - maxEntryAgeMs;
  for (const [key, entry] of [...entries.entries()]) {
    const ts = Date.parse(entry.updatedAt);
    if (!Number.isFinite(ts) || ts < cutoffMs) {
      entries.delete(key);
      changed = true;
    }
  }
  if (entries.size <= maxEntries) return changed;
  const sorted = [...entries.entries()].sort((a, b) => {
    const diff = Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt);
    return diff !== 0 ? diff : a[0] < b[0] ? -1 : 1;
  });
  for (const [key] of sorted.slice(maxEntries)) {
    entries.delete(key);
    changed = true;
  }
  return changed;
}

function readEntriesFromFile(
  filePath: string,
  logger: Pick<ServerLogger, "warn">,
  nowMs: number,
  maxEntries: number,
  maxEntryAgeMs: number,
): Map<string, StoredProjectResolutionEntry> {
  const entries = new Map<string, StoredProjectResolutionEntry>();
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err: unknown) {
    const code = extractErrorCode(err);
    if (code !== "ENOENT") {
      logger.warn("project_resolution_cache_error", { op: "read", errorCode: code });
    }
    return entries;
  }
  try {
    const parsed = parseJson(raw, CacheFileSchema);
    for (const item of parsed.entries) {
      const mapped = parseEntry(item);
      if (mapped !== null) entries.set(`${mapped.machineCode}::${mapped.cwd}`, mapped);
    }
    pruneEntries(entries, nowMs, maxEntries, maxEntryAgeMs);
  } catch (err: unknown) {
    logger.warn("project_resolution_cache_error", { op: "parse", errorCode: extractErrorCode(err) });
  }
  return entries;
}

function writeEntriesToFile(
  filePath: string,
  entries: ReadonlyMap<string, StoredProjectResolutionEntry>,
  logger: Pick<ServerLogger, "warn">,
): void {
  const tempPath = `${filePath}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
  const payload = { version: 1 as const, entries: [...entries.values()].map(serializeEntry) };
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(tempPath, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, filePath);
  } catch (err: unknown) {
    try {
      rmSync(tempPath, { force: true });
    } catch (cleanupErr: unknown) {
      if (extractErrorCode(cleanupErr) !== "ENOENT") {
        logger.warn("project_resolution_cache_error", { op: "cleanup", errorCode: extractErrorCode(cleanupErr) });
      }
    }
    logger.warn("project_resolution_cache_error", { op: "write", errorCode: extractErrorCode(err) });
  }
}

export function createFileProjectResolutionCacheStore(
  filePath: string,
  logger: Pick<ServerLogger, "warn">,
  options?: FileProjectResolutionCacheOptions,
): ProjectResolutionCacheStore {
  const now = options?.now ?? (() => Date.now());
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES);
  const maxEntryAgeMs = Math.max(1, options?.maxEntryAgeMs ?? DEFAULT_MAX_ENTRY_AGE_MS);
  const touchIntervalMs = Math.max(0, options?.touchIntervalMs ?? DEFAULT_TOUCH_INTERVAL_MS);
  const entries = readEntriesFromFile(filePath, logger, now(), maxEntries, maxEntryAgeMs);
  return {
    listProjectResolutionCache(): readonly StoredProjectResolutionEntry[] {
      return [...entries.values()];
    },
    upsertProjectResolutionCache(input: UpsertProjectResolutionEntryInput): void {
      const key = `${input.machineCode}::${input.cwd}`;
      const existing = entries.get(key);
      const inputMs = Date.parse(input.updatedAt);
      const existingMs = existing !== undefined ? Date.parse(existing.updatedAt) : Number.NaN;
      const unchangedContent = sameCachedContent(existing, input);
      const recentlyTouched =
        unchangedContent &&
        Number.isFinite(inputMs) &&
        Number.isFinite(existingMs) &&
        inputMs - existingMs < touchIntervalMs;
      if (!recentlyTouched) {
        entries.set(key, input);
      }
      const pruned = pruneEntries(entries, Number.isFinite(inputMs) ? inputMs : now(), maxEntries, maxEntryAgeMs);
      if (!recentlyTouched || pruned) {
        writeEntriesToFile(filePath, entries, logger);
      }
    },
    deleteProjectResolutionCache(machineCode: MachineCode, cwd: string): void {
      const key = `${machineCode}::${cwd}`;
      if (!entries.delete(key)) return;
      pruneEntries(entries, now(), maxEntries, maxEntryAgeMs);
      writeEntriesToFile(filePath, entries, logger);
    },
  };
}
