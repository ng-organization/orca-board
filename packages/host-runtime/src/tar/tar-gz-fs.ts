import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, symlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import {
  TarExtractError,
  createTarExtractSink,
  type TarExtractFileHandle,
  type TarExtractFs,
} from "./tar-extract.ts";
import {
  createTarEntryInspector,
  type TarInspectErrorCode,
  type TarInspectResult,
} from "./tar-inspect.ts";

export type TarGzExtractErrorCode =
  | "ARCHIVE_UNSAFE_ENTRIES"
  | "EXTRACT_DEST_NOT_EMPTY"
  | "EXTRACT_FAILED";

export interface TarGzExtractFailure {
  readonly ok: false;
  readonly code: TarGzExtractErrorCode;
  readonly message: string;
  readonly tarCode?: TarInspectErrorCode;
}

export type ExtractTarGzResult =
  | { readonly ok: true; readonly createdDest: boolean }
  | TarGzExtractFailure;

export class TarGzExtractError extends Error {
  readonly code: TarGzExtractErrorCode;
  readonly tarCode: TarInspectErrorCode | undefined;

  constructor(
    code: TarGzExtractErrorCode,
    message: string,
    tarCode?: TarInspectErrorCode,
  ) {
    super(message);
    this.name = "TarGzExtractError";
    this.code = code;
    this.tarCode = tarCode;
  }
}

export function toTarStreamBytes(
  chunk: unknown,
  encoding: BufferEncoding,
): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  return Buffer.from(String(chunk), encoding);
}

function isErrnoWithCode(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && err.code === code;
}

export function tarErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function buildUnsafeTarFailure(err: TarExtractError): TarGzExtractFailure {
  return {
    ok: false,
    code: "ARCHIVE_UNSAFE_ENTRIES",
    tarCode: err.failure.code,
    message: `Refusing unsafe tar archive (${err.failure.code}): ${err.failure.message}`,
  };
}

export async function inspectTarGzFile(
  archivePath: string,
): Promise<TarInspectResult> {
  const inspector = createTarEntryInspector();
  const sink = new Writable({
    write(chunk, encoding, callback) {
      inspector.push(toTarStreamBytes(chunk, encoding));
      callback();
    },
  });
  try {
    await pipeline(createReadStream(archivePath), createGunzip(), sink);
    return inspector.finish();
  } catch (err: unknown) {
    return {
      ok: false,
      code: "TAR_MALFORMED",
      message: `Failed to inspect tar.gz archive (${tarErrorMessage(err)}).`,
    };
  }
}

function createDiskTarExtractFs(destDir: string): TarExtractFs {
  const ensuredDirs = new Set<string>([destDir]);
  async function ensureDirCached(dirPath: string): Promise<void> {
    if (ensuredDirs.has(dirPath)) return;
    await mkdir(dirPath, { recursive: true, mode: 0o755 });
    ensuredDirs.add(dirPath);
  }
  return {
    async ensureDir(relPath: string): Promise<void> {
      const target = relPath === "." ? destDir : join(destDir, relPath);
      await ensureDirCached(target);
    },
    async openExclusiveFile(
      relPath: string,
      mode: number,
    ): Promise<TarExtractFileHandle> {
      const fullPath = join(destDir, relPath);
      await ensureDirCached(dirname(fullPath));
      const handle = await open(fullPath, "wx", mode);
      return {
        async write(chunk: Uint8Array): Promise<void> {
          await handle.write(chunk, 0, chunk.length);
        },
        async chmod(nextMode: number): Promise<void> {
          await handle.chmod(nextMode);
        },
        async close(): Promise<void> {
          await handle.close();
        },
      };
    },
    async createSymlink(relPath: string, target: string): Promise<void> {
      const fullPath = join(destDir, relPath);
      await ensureDirCached(dirname(fullPath));
      await symlink(target, fullPath);
    },
    realpathRoot(): Promise<string> {
      return realpath(destDir);
    },
    realpathEntry(relPath: string): Promise<string> {
      return realpath(join(destDir, relPath));
    },
  };
}

async function inspectExistingDestination(
  destDir: string,
): Promise<ExtractTarGzResult | null> {
  try {
    const st = await lstat(destDir);
    if (!st.isDirectory()) {
      return {
        ok: false,
        code: "EXTRACT_DEST_NOT_EMPTY",
        message: `Extraction destination "${destDir}" is not a directory.`,
      };
    }
  } catch (err: unknown) {
    if (isErrnoWithCode(err, "ENOENT")) return null;
    throw err;
  }
  const existing = await readdir(destDir);
  if (existing.length > 0) {
    return {
      ok: false,
      code: "EXTRACT_DEST_NOT_EMPTY",
      message: `Extraction destination "${destDir}" must be empty.`,
    };
  }
  return { ok: true, createdDest: false };
}

async function prepareEmptyDestination(
  destDir: string,
): Promise<ExtractTarGzResult> {
  try {
    const existingResult = await inspectExistingDestination(destDir);
    if (existingResult !== null) return existingResult;
    await mkdir(destDir, { recursive: true, mode: 0o755 });
    return { ok: true, createdDest: true };
  } catch (err: unknown) {
    return {
      ok: false,
      code: "EXTRACT_FAILED",
      message: `Unable to prepare extraction destination "${destDir}": ${tarErrorMessage(err)}`,
    };
  }
}

export async function cleanupExtractedDestination(
  destDir: string,
  createdDest: boolean,
): Promise<void> {
  if (createdDest) {
    await rm(destDir, { recursive: true, force: true });
    return;
  }
  const items = await readdir(destDir);
  await Promise.all(
    items.map((name) => rm(join(destDir, name), { recursive: true, force: true })),
  );
}

function classifyExtractError(
  err: unknown,
  destDir: string,
): TarGzExtractFailure {
  if (err instanceof TarExtractError) {
    return buildUnsafeTarFailure(err);
  }
  if (isErrnoWithCode(err, "EEXIST")) {
    return {
      ok: false,
      code: "ARCHIVE_UNSAFE_ENTRIES",
      message: `Refusing archive entry that attempted to overwrite an existing path (${tarErrorMessage(err)}).`,
    };
  }
  return {
    ok: false,
    code: "EXTRACT_FAILED",
    message: `Failed to extract tar.gz archive into "${destDir}": ${tarErrorMessage(err)}`,
  };
}

async function streamTarGzToDisk(
  archivePath: string,
  destDir: string,
): Promise<{ readonly ok: true } | TarGzExtractFailure> {
  const extractSink = createTarExtractSink(createDiskTarExtractFs(destDir));
  const writable = new Writable({
    write(chunk, encoding, callback) {
      extractSink
        .writeChunk(toTarStreamBytes(chunk, encoding))
        .then(() => {
          callback();
        })
        .catch((err: unknown) => {
          callback(err instanceof Error ? err : new Error(String(err)));
        });
    },
    final(callback) {
      extractSink
        .finish()
        .then(() => {
          callback();
        })
        .catch((err: unknown) => {
          callback(err instanceof Error ? err : new Error(String(err)));
        });
    },
  });
  try {
    await pipeline(createReadStream(archivePath), createGunzip(), writable);
    return { ok: true };
  } catch (err: unknown) {
    await extractSink.abort();
    return classifyExtractError(err, destDir);
  }
}

export async function extractTarGzToEmptyDir(
  archivePath: string,
  destDir: string,
): Promise<ExtractTarGzResult> {
  const prep = await prepareEmptyDestination(destDir);
  if (!prep.ok) return prep;

  const extracted = await streamTarGzToDisk(archivePath, destDir);
  if (!extracted.ok) {
    await cleanupExtractedDestination(destDir, prep.createdDest);
    return extracted;
  }
  return { ok: true, createdDest: prep.createdDest };
}

export async function replaceSymlinkAtomic(
  linkPath: string,
  target: string,
): Promise<void> {
  const parentDir = dirname(linkPath);
  const tmpLink = join(parentDir, `.${basename(linkPath)}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    await symlink(target, tmpLink);
    await rename(tmpLink, linkPath);
    const dirHandle = await open(parentDir, "r");
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch (err: unknown) {
    await rm(tmpLink, { force: true });
    throw err;
  }
}
