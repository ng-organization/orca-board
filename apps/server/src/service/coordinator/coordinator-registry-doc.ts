import { createHash } from "node:crypto";
import { z } from "zod";
import { CoordinatorRegistrySchema, type CoordinatorRegistry } from "./coordinator-registry.ts";

/*
 * What the coordinator registry looks like inside its herdr-core document, one document per project:
 * { format, writeId, registry }. Everything here is pure; reading and writing is in coordinator-registry-store.ts.
 */

type Fields = Readonly<Record<string, unknown>>;
/** Turns the registry of one format into that of the next by filling in what it lacks. It is not to throw: the check is after it. */
type Upgrade = (registry: Fields) => Fields;

/** `upgrades[n]` leads from format n + 1 to n + 2. The format in use is always the number of upgrades + 1. */
export const REGISTRY_UPGRADES: readonly Upgrade[] = [];

const DOC_NAME_PREFIX = "orca-coord-";
/** 80 bits. With the prefix that makes 31 characters; herdr-core takes 32. */
const DOC_NAME_HASH_LENGTH = 20;

const KIB = 1024;
/** herdr-core takes a document of up to this many bytes of JSON. */
const MAX_DOCUMENT_BYTES = 1024 * KIB;
/** The most a note or a confirmation may take. Whoever accepts them enforces it; real notes are 14 to 52 KB. */
const MAX_BODY_BYTES = 64 * KIB;
/** One confirmation, and the note twice: from the promotion until the end it is in `replacement` and `lastHandoff`. */
const BODIES_DURING_REPLACEMENT = 3;
/** Everything else a replacement adds: ids, stages, instructions, terminals waiting to be closed. A few KB at most. */
const REST_DURING_REPLACEMENT_BYTES = 64 * KIB;
/**
 * No new message is stored when the document would become larger than this (768 KiB), so that a replacement can still
 * be written from beginning to end with every stored message in place.
 */
const MAX_BYTES_WITH_NEW_MESSAGE =
  MAX_DOCUMENT_BYTES - BODIES_DURING_REPLACEMENT * MAX_BODY_BYTES - REST_DURING_REPLACEMENT_BYTES;

/** Messages from the board and from patrols together: the registry does not tell them apart. */
const MAX_OTHER_PROCESSED_IDS = 1000;

const WrittenFormatSchema = z.looseObject({ format: z.int().positive() });
const StoredSchema = z.strictObject({
  format: z.int().positive(),
  /** Another one for every write that is tried: the only proof that a stored registry is the one from that write. */
  writeId: z.string().min(1),
  registry: z.record(z.string(), z.unknown()),
});
type StoredValue = z.infer<typeof StoredSchema>;

type ParsedRegistry =
  | { readonly state: "damaged" }
  /** Written by a newer program, so nothing else about it can be judged. */
  | { readonly state: "too_new"; readonly format: number }
  | { readonly state: "found"; readonly registry: CoordinatorRegistry; readonly writeId: string };

export function coordinatorRegistryDocName(projectId: string): string {
  return DOC_NAME_PREFIX + createHash("sha256").update(projectId).digest("hex").slice(0, DOC_NAME_HASH_LENGTH);
}

export function emptyRegistry(projectId: string): CoordinatorRegistry {
  return {
    projectId, current: null, pendingClose: [], recentTerminalIds: [], replacement: null, lastHandoff: null,
    instructions: [], messages: [], notices: [], processedIds: { reports: [], others: [] },
    lastFailure: null, lastDeferral: null, retryNotBefore: null, usage: null, thresholdTooHigh: null,
  };
}

export function parseStoredRegistry(raw: unknown, upgrades: readonly Upgrade[]): ParsedRegistry {
  const written = WrittenFormatSchema.safeParse(raw);
  if (!written.success) return { state: "damaged" };
  const { format } = written.data;
  if (format > upgrades.length + 1) return { state: "too_new", format };
  const stored = StoredSchema.safeParse(raw);
  if (!stored.success) return { state: "damaged" };
  const upgraded = upgrades.slice(format - 1).reduce<Fields>((registry, upgrade) => upgrade(registry), stored.data.registry);
  const registry = CoordinatorRegistrySchema.safeParse(upgraded);
  if (!registry.success) return { state: "damaged" };
  return { state: "found", registry: registry.data, writeId: stored.data.writeId };
}

/** Throws for a registry that could not be read back: once stored, it would lock its project out for good. */
export function toStoredValue(registry: CoordinatorRegistry, writeId: string): StoredValue {
  const { processedIds } = registry;
  const others = processedIds.others.slice(-MAX_OTHER_PROCESSED_IDS);
  const trimmed = CoordinatorRegistrySchema.parse({ ...registry, processedIds: { ...processedIds, others } });
  return { format: REGISTRY_UPGRADES.length + 1, writeId, registry: trimmed };
}

export function hasRoomForNewMessage(value: StoredValue): boolean {
  return Buffer.byteLength(JSON.stringify(value)) <= MAX_BYTES_WITH_NEW_MESSAGE;
}
