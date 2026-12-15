import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { TarExtractError } from "./tar-extract.ts";
import {
  buildUnsafeTarFailure,
  tarErrorMessage,
  toTarStreamBytes,
  type TarGzExtractFailure,
} from "./tar-gz-fs.ts";
import {
  createTarStreamParser,
  type InspectedTarEntry,
  type TarParseEvent,
  type TarStreamParser,
} from "./tar-inspect.ts";
import { canonicalTarLookupKey } from "./tar-path-rules.ts";

export type TarSnapshotEntry =
  | { readonly kind: "directory" }
  | { readonly kind: "symlink"; readonly linkTarget: string }
  | {
      readonly kind: "file";
      readonly executable: boolean;
      readonly size: number;
      readonly sha256: string;
    };

export type SnapshotTarGzResult =
  | { readonly ok: true; readonly entries: ReadonlyMap<string, TarSnapshotEntry> }
  | TarGzExtractFailure;

interface ActiveFileDigest {
  readonly entry: InspectedTarEntry;
  readonly hash: Hash;
  written: number;
}

interface SnapshotMutableState {
  readonly entries: Map<string, TarSnapshotEntry>;
  activeFile: ActiveFileDigest | null;
}

function applySnapshotEvent(
  state: SnapshotMutableState,
  event: TarParseEvent,
): void {
  if (event.type === "entry_start") {
    const { entry } = event;
    if (entry.kind === "directory") {
      if (entry.normalizedPath !== ".") {
        state.entries.set(entry.normalizedPath, { kind: "directory" });
      }
      return;
    }
    if (entry.kind === "symlink") {
      state.entries.set(entry.normalizedPath, {
        kind: "symlink",
        linkTarget: entry.linkTarget ?? "",
      });
      return;
    }
    state.activeFile = { entry, hash: createHash("sha256"), written: 0 };
    return;
  }
  if (event.type === "entry_data") {
    if (state.activeFile === null) {
      throw new TarExtractError({
        ok: false,
        code: "TAR_MALFORMED",
        message: `Unexpected tar data without active file entry for "${event.entry.normalizedPath}".`,
      });
    }
    state.activeFile.hash.update(event.chunk);
    state.activeFile.written += event.chunk.length;
    return;
  }
  if (event.entry.kind === "file") {
    const active = state.activeFile;
    state.activeFile = null;
    if (active === null || active.written !== active.entry.size) {
      throw new TarExtractError({
        ok: false,
        code: "TAR_MALFORMED",
        message: `File entry "${event.entry.normalizedPath}" ended with mismatched byte count.`,
      });
    }
    state.entries.set(active.entry.normalizedPath, {
      kind: "file",
      executable: (active.entry.mode & 0o111) !== 0,
      size: active.entry.size,
      sha256: active.hash.digest("hex"),
    });
  }
}

function assertParentNotRegularFile(
  stack: readonly string[],
  byKey: ReadonlyMap<string, InspectedTarEntry>,
  symlinkPath: string,
): void {
  if (stack.length === 0) return;
  const current = byKey.get(canonicalTarLookupKey(stack.join("/")));
  if (current?.kind === "file") {
    throw new TarExtractError({
      ok: false,
      code: "TAR_SYMLINK_ESCAPE",
      path: symlinkPath,
      message: `Symlink "${symlinkPath}" traverses non-directory "${stack.join("/")}".`,
    });
  }
}

function verifySingleSymlinkResolution(
  entry: InspectedTarEntry,
  byKey: ReadonlyMap<string, InspectedTarEntry>,
): void {
  const stack = entry.normalizedPath.split("/").slice(0, -1);
  for (const seg of (entry.linkTarget ?? "").split("/")) {
    if (seg.length === 0 || seg === ".") continue;
    assertParentNotRegularFile(stack, byKey, entry.normalizedPath);
    if (seg === "..") {
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  if (stack.length === 0) return;
  const resolvedPath = stack.join("/");
  if (!byKey.has(canonicalTarLookupKey(resolvedPath))) {
    throw new TarExtractError({
      ok: false,
      code: "TAR_SYMLINK_ESCAPE",
      path: entry.normalizedPath,
      message: `Extracted symlink "${entry.normalizedPath}" points to missing archive target "${resolvedPath}".`,
    });
  }
}

function verifySnapshotSymlinks(entries: readonly InspectedTarEntry[]): void {
  const byKey = new Map<string, InspectedTarEntry>();
  for (const entry of entries) {
    byKey.set(canonicalTarLookupKey(entry.normalizedPath), entry);
  }
  for (const entry of entries) {
    if (entry.kind === "symlink") {
      verifySingleSymlinkResolution(entry, byKey);
    }
  }
}

function createSnapshotWritable(
  parser: TarStreamParser,
  state: SnapshotMutableState,
): Writable {
  return new Writable({
    write(chunk, encoding, callback) {
      try {
        const step = parser.push(toTarStreamBytes(chunk, encoding));
        if (!step.ok) {
          callback(new TarExtractError(step));
          return;
        }
        for (const event of step.events) {
          applySnapshotEvent(state, event);
        }
        callback();
      } catch (err: unknown) {
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    },
    final(callback) {
      try {
        if (state.activeFile !== null) {
          callback(
            new TarExtractError({
              ok: false,
              code: "TAR_MALFORMED",
              message: "Truncated tar archive with unfinished file entry.",
            }),
          );
          return;
        }
        const finished = parser.finish();
        if (!finished.ok) {
          callback(new TarExtractError(finished));
          return;
        }
        verifySnapshotSymlinks(finished.entries);
        callback();
      } catch (err: unknown) {
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });
}

export async function snapshotTarGzFile(
  archivePath: string,
): Promise<SnapshotTarGzResult> {
  const parser = createTarStreamParser();
  const state: SnapshotMutableState = {
    entries: new Map<string, TarSnapshotEntry>(),
    activeFile: null,
  };
  const writable = createSnapshotWritable(parser, state);
  try {
    await pipeline(createReadStream(archivePath), createGunzip(), writable);
    return { ok: true, entries: state.entries };
  } catch (err: unknown) {
    if (err instanceof TarExtractError) {
      return buildUnsafeTarFailure(err);
    }
    return {
      ok: false,
      code: "EXTRACT_FAILED",
      message: `Failed to snapshot tar.gz archive "${archivePath}": ${tarErrorMessage(err)}`,
    };
  }
}
