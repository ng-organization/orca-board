import { randomBytes } from "node:crypto";
import type { Readable } from "node:stream";
import type { ServerLogger } from "../adapters/logger.ts";
import type {
  ArtifactClearReason,
  ArtifactFile,
  ArtifactRecord,
  SqliteArtifactRepo,
} from "../adapters/sqlite/sqlite-artifacts.ts";
import { ArtifactFiles, fileErrorCode } from "./artifact-files.ts";

const DAY_MS = 86_400_000;

type ArtifactRepo = Pick<SqliteArtifactRepo, "insert" | "get" | "list" | "markCleared" | "listPlacedBefore" | "sumLiveBytes">;

interface ArtifactStoreOptions {
  readonly rootDir: string;
  readonly repo: ArtifactRepo;
  readonly limits: { readonly maxTotalBytes: number; readonly retentionDays: number };
  readonly now: () => Date;
  readonly logger: ServerLogger;
}

/** What the caller supplies; the store adds the id, the time, and each file's size and fingerprint. */
type ArtifactDraft = Omit<ArtifactRecord, "id" | "placedAt" | "files" | "cleared"> & {
  readonly files: readonly (Omit<ArtifactFile, "sizeBytes" | "sha256"> & { readonly content: AsyncIterable<Uint8Array> })[];
};

interface Reservation {
  release(): void;
}

type ReserveResult =
  | { readonly ok: true; readonly reservation: Reservation }
  | { readonly ok: false; readonly usedBytes: number; readonly maxTotalBytes: number };

interface PlaceResult {
  readonly record: ArtifactRecord;
  readonly alreadyPlaced: boolean;
}

type OpenFileResult =
  | { readonly status: "ok"; readonly record: ArtifactRecord; readonly file: ArtifactFile; readonly content: Readable }
  | { readonly status: "expired" | "deleted"; readonly clearedAt: string }
  | { readonly status: "missing" | "not_found" };

type DiscardResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

function describeCleared(cleared: NonNullable<ArtifactRecord["cleared"]>): OpenFileResult {
  return cleared.reason === "missing" ? { status: "missing" } : { status: cleared.reason, clearedAt: cleared.at };
}

/**
 * Keeps artifacts: bytes on disk, records in the database. Placing writes files, renames, then records;
 * clearing records, then deletes. A process dying halfway leaves unclaimed files, never a record without them.
 */
export class ArtifactStore {
  private readonly files: ArtifactFiles;
  private readonly options: ArtifactStoreOptions;
  /** Reservations not yet given back, by the bytes they hold. */
  private readonly held = new Map<Reservation, number>();
  /** Those an `add` is working under; releasing one of them early would free space still being written. */
  private readonly inUse = new Set<Reservation>();

  constructor(options: ArtifactStoreOptions) {
    this.options = options;
    this.files = new ArtifactFiles(options.rootDir);
  }

  /** Takes space before anything is written, so that two uploads cannot both see room for one. */
  reserve(bytes: number): ReserveResult {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error(`cannot reserve ${String(bytes)} bytes`);
    const { maxTotalBytes } = this.options.limits;
    const usedBytes = [...this.held.values()].reduce((sum, held) => sum + held, this.options.repo.sumLiveBytes());
    if (bytes > maxTotalBytes - usedBytes) return { ok: false, usedBytes, maxTotalBytes };
    const reservation: Reservation = {
      release: () => {
        if (!this.inUse.has(reservation)) this.held.delete(reservation);
      },
    };
    this.held.set(reservation, bytes);
    return { ok: true, reservation };
  }

  /** Uses up the reservation, whether or not the artifact is placed. */
  async add(reservation: Reservation, draft: ArtifactDraft): Promise<PlaceResult> {
    const bytes = this.held.get(reservation);
    if (bytes === undefined || this.inUse.has(reservation)) throw new Error("the reservation is already used up");
    this.inUse.add(reservation);
    const id = randomBytes(16).toString("hex");
    try {
      const written = await this.files.stage(id, draft.files.map((file) => file.content), bytes);
      this.files.publish(id);
      return this.record(id, draft, written);
    } catch (err: unknown) {
      this.discard(id, "staged");
      this.discard(id, "published");
      throw err;
    } finally {
      this.inUse.delete(reservation);
      this.held.delete(reservation);
    }
  }

  openFile(id: string, index: number): OpenFileResult {
    const record = this.options.repo.get(id);
    const file = record?.files[index - 1];
    if (record === null || file === undefined) return { status: "not_found" };
    if (record.cleared !== null) return describeCleared(record.cleared);
    try {
      return { status: "ok", record, file, content: this.files.read(record.id, index) };
    } catch (err: unknown) {
      // It may have been cleared since the lookup above.
      const cleared = this.options.repo.get(id)?.cleared ?? null;
      if (cleared !== null) return describeCleared(cleared);
      if (fileErrorCode(err) === "ENOENT") return { status: "missing" };
      throw err;
    }
  }

  get(id: string): ArtifactRecord | null {
    return this.options.repo.get(id);
  }

  list(filter: { readonly projectId: string; readonly issue?: number }): readonly ArtifactRecord[] {
    return this.options.repo.list(filter);
  }

  remove(id: string): "removed" | "already_cleared" | "not_found" {
    if (this.options.repo.get(id) === null) return "not_found";
    return this.clear(id, "deleted") ? "removed" : "already_cleared";
  }

  /**
   * For the timer: looks at records only, so an upload between its rename and its record is safe.
   * Logs and never throws, because an error inside a timer would take the server down.
   */
  clearExpired(): void {
    let expired: readonly ArtifactRecord[] = [];
    try {
      const cutoff = this.options.now().getTime() - this.options.limits.retentionDays * DAY_MS;
      expired = this.options.repo.listPlacedBefore(new Date(cutoff).toISOString());
    } catch (err: unknown) {
      this.options.logger.error("artifact_expiry_failed", { code: fileErrorCode(err) });
    }
    for (const { id } of expired) {
      try {
        this.clear(id, "expired");
      } catch (err: unknown) {
        this.options.logger.error("artifact_expiry_failed", { artifactId: id, code: fileErrorCode(err) });
      }
    }
  }

  /** Only before requests are accepted: an upload in progress looks exactly like what this removes. */
  clearOrphans(): void {
    const published = this.files.listPublished();
    const staged = this.files.listStaged();
    // No record at all, or one that says it is cleared.
    const orphans = published.ids.filter((id) => this.options.repo.get(id)?.cleared !== null);
    const leftovers = [
      ...staged.ids.map((id) => ({ id, side: "staged" as const })),
      ...orphans.map((id) => ({ id, side: "published" as const })),
    ];
    for (const { id, side } of leftovers) {
      if (this.discard(id, side).ok) this.options.logger.info("artifact_orphan_removed", { artifactId: id });
    }
    const kept = published.foreign.length + staged.foreign.length;
    if (kept > 0) this.options.logger.warn("artifact_foreign_entries_kept", { count: kept });
  }

  /** Writes the record of a published folder, or drops the folder in favour of the same upload placed earlier. */
  private record(id: string, draft: ArtifactDraft, written: Awaited<ReturnType<ArtifactFiles["stage"]>>): PlaceResult {
    const record: ArtifactRecord = {
      ...draft,
      id,
      note: draft.note === "" ? null : draft.note,
      placedAt: this.options.now().toISOString(),
      files: draft.files.map(({ originalName, mimeType, width, height }, index) => {
        const measured = written[index];
        if (measured === undefined) throw new Error(`artifact ${id} is missing file ${String(index + 1)}`);
        return { originalName, mimeType, width, height, ...measured };
      }),
      cleared: null,
    };
    const result = this.options.repo.insert(record);
    if (result.inserted) {
      const sizeBytes = record.files.reduce((sum, file) => sum + file.sizeBytes, 0);
      this.options.logger.info("artifact_placed", { artifactId: id, kind: record.kind, sizeBytes });
      return { record: result.record, alreadyPlaced: false };
    }
    const stale = this.staleReason(result.record);
    if (stale !== null) {
      this.clear(result.record.id, stale);
      return this.record(id, draft, written);
    }
    this.discard(id, "published");
    this.options.logger.info("artifact_already_placed", { artifactId: result.record.id });
    return { record: result.record, alreadyPlaced: true };
  }

  /** Why an earlier record can no longer stand for this upload, or null when it still can. */
  private staleReason(existing: ArtifactRecord): ArtifactClearReason | null {
    const age = this.options.now().getTime() - Date.parse(existing.placedAt);
    if (age >= this.options.limits.retentionDays * DAY_MS) return "expired";
    return this.files.hasFiles(existing.id, existing.files.length) ? null : "missing";
  }

  private clear(id: string, reason: ArtifactClearReason): boolean {
    if (!this.options.repo.markCleared(id, { at: this.options.now().toISOString(), reason })) return false;
    this.discard(id, "published");
    this.options.logger.info("artifact_cleared", { artifactId: id, reason });
    return true;
  }

  /**
   * Deletes one folder, or logs why it could not: that must neither stop a cleanup (and with it the server's
   * start) nor replace the error being handled. What stays is picked up by the next start.
   */
  private discard(id: string, side: "staged" | "published"): DiscardResult {
    try {
      if (side === "staged") this.files.removeStaged(id);
      else this.files.removePublished(id);
      return { ok: true };
    } catch (err: unknown) {
      const reason = fileErrorCode(err);
      this.options.logger.warn("artifact_delete_failed", { artifactId: id, code: reason });
      return { ok: false, reason };
    }
  }
}
