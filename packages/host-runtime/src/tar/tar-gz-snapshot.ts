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

export type TarSnapshotEntry =
  | { readonly kind: "directory" }
  | { readonly kind: "symlink"; readonly linkTarget: string }
  | { readonly kind: "file"; readonly executable: boolean; readonly size: number; readonly sha256: string };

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

type ArchiveTreeNode =
  | { readonly kind: "directory" }
  | { readonly kind: "file" }
  | { readonly kind: "symlink"; readonly linkTarget: string };

type ResolvedArchiveTarget =
  | { readonly kind: "directory"; readonly dirStack: string[] }
  | { readonly kind: "file" };

interface LinkResolutionContext {
  readonly symlinkPath: string;
  readonly tree: ReadonlyMap<string, ArchiveTreeNode>;
}

const MAX_SYMLINK_HOPS = 40;

function applySnapshotEvent(state: SnapshotMutableState, event: TarParseEvent): void {
  if (event.type === "entry_start") {
    const { entry } = event;
    if (entry.kind === "directory") {
      if (entry.normalizedPath !== ".") state.entries.set(entry.normalizedPath, { kind: "directory" });
      return;
    }
    if (entry.kind === "symlink") {
      state.entries.set(entry.normalizedPath, { kind: "symlink", linkTarget: entry.linkTarget ?? "" });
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

function registerImplicitAncestors(normalizedPath: string, tree: Map<string, ArchiveTreeNode>): void {
  const parts = normalizedPath.split("/");
  let prefix = "";
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (part === undefined) continue;
    prefix = prefix.length === 0 ? part : `${prefix}/${part}`;
    if (!tree.has(prefix)) tree.set(prefix, { kind: "directory" });
  }
}

function buildExactArchiveTree(entries: readonly InspectedTarEntry[]): Map<string, ArchiveTreeNode> {
  const tree = new Map<string, ArchiveTreeNode>();
  for (const entry of entries) {
    if (entry.normalizedPath === ".") continue;
    tree.set(
      entry.normalizedPath,
      entry.kind === "symlink" ? { kind: "symlink", linkTarget: entry.linkTarget ?? "" } : { kind: entry.kind },
    );
  }
  for (const entry of entries) {
    if (entry.normalizedPath !== ".") registerImplicitAncestors(entry.normalizedPath, tree);
  }
  return tree;
}

function throwSymlinkEscape(symlinkPath: string, message: string): never {
  throw new TarExtractError({ ok: false, code: "TAR_SYMLINK_ESCAPE", path: symlinkPath, message });
}

function resolveNamedSegment(
  ctx: LinkResolutionContext,
  stack: readonly string[],
  segment: string,
  requireDirectory: boolean,
  remainingHops: number,
): ResolvedArchiveTarget {
  const nextStack = [...stack, segment];
  const candidatePath = nextStack.join("/");
  const node = ctx.tree.get(candidatePath);
  if (node === undefined) {
    throwSymlinkEscape(ctx.symlinkPath, `Extracted symlink "${ctx.symlinkPath}" points to missing archive target "${candidatePath}".`);
  }
  if (node.kind === "directory") return { kind: "directory", dirStack: nextStack };
  if (node.kind === "file") {
    if (requireDirectory) {
      throwSymlinkEscape(ctx.symlinkPath, `Symlink "${ctx.symlinkPath}" traverses non-directory "${candidatePath}".`);
    }
    return { kind: "file" };
  }
  return resolvePosixLinkTarget(ctx, stack, node.linkTarget, requireDirectory, remainingHops - 1);
}

function stepSingleLinkSegment(
  ctx: LinkResolutionContext,
  linkTarget: string,
  stack: string[],
  segment: string,
  requireDirectory: boolean,
  remainingHops: number,
): ResolvedArchiveTarget {
  if (segment.length === 0 || segment === ".") return { kind: "directory", dirStack: stack };
  if (segment === "..") {
    if (stack.length === 0) {
      throwSymlinkEscape(ctx.symlinkPath, `Symlink "${ctx.symlinkPath}" -> "${linkTarget}" escapes archive root.`);
    }
    return { kind: "directory", dirStack: stack.slice(0, -1) };
  }
  return resolveNamedSegment(ctx, stack, segment, requireDirectory, remainingHops);
}

function resolvePosixLinkTarget(
  ctx: LinkResolutionContext,
  baseDirStack: readonly string[],
  linkTarget: string,
  requireDirectory: boolean,
  remainingHops: number,
): ResolvedArchiveTarget {
  if (remainingHops <= 0) {
    throwSymlinkEscape(ctx.symlinkPath, `Symlink "${ctx.symlinkPath}" exceeded maximum resolution depth.`);
  }
  if (linkTarget.length === 0 || linkTarget.startsWith("/")) {
    throwSymlinkEscape(ctx.symlinkPath, `Unsafe symlink target "${linkTarget}" for "${ctx.symlinkPath}".`);
  }
  let stack = [...baseDirStack];
  const rawSegments = linkTarget.split("/");
  for (let i = 0; i < rawSegments.length; i += 1) {
    const isLast = i === rawSegments.length - 1;
    const stepped = stepSingleLinkSegment(
      ctx,
      linkTarget,
      stack,
      rawSegments[i] ?? "",
      !isLast || requireDirectory,
      remainingHops,
    );
    if (stepped.kind === "file") return stepped;
    stack = stepped.dirStack;
  }
  return { kind: "directory", dirStack: stack };
}

function verifySnapshotSymlinks(entries: readonly InspectedTarEntry[]): void {
  const tree = buildExactArchiveTree(entries);
  for (const entry of entries) {
    if (entry.kind !== "symlink") continue;
    resolvePosixLinkTarget(
      { symlinkPath: entry.normalizedPath, tree },
      entry.normalizedPath.split("/").slice(0, -1),
      entry.linkTarget ?? "",
      false,
      MAX_SYMLINK_HOPS,
    );
  }
}

function createSnapshotWritable(parser: TarStreamParser, state: SnapshotMutableState): Writable {
  return new Writable({
    write(chunk, encoding, callback) {
      try {
        const step = parser.push(toTarStreamBytes(chunk, encoding));
        if (!step.ok) {
          callback(new TarExtractError(step));
          return;
        }
        for (const event of step.events) applySnapshotEvent(state, event);
        callback();
      } catch (err: unknown) {
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    },
    final(callback) {
      try {
        if (state.activeFile !== null) {
          callback(new TarExtractError({ ok: false, code: "TAR_MALFORMED", message: "Truncated tar archive with unfinished file entry." }));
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

export async function snapshotTarGzFile(archivePath: string): Promise<SnapshotTarGzResult> {
  const parser = createTarStreamParser();
  const state: SnapshotMutableState = { entries: new Map<string, TarSnapshotEntry>(), activeFile: null };
  const writable = createSnapshotWritable(parser, state);
  try {
    await pipeline(createReadStream(archivePath), createGunzip(), writable);
    return { ok: true, entries: state.entries };
  } catch (err: unknown) {
    if (err instanceof TarExtractError) return buildUnsafeTarFailure(err);
    return {
      ok: false,
      code: "EXTRACT_FAILED",
      message: `Failed to snapshot tar.gz archive "${archivePath}": ${tarErrorMessage(err)}`,
    };
  }
}
