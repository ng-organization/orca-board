import { createHash } from "node:crypto";
import { chmodSync, closeSync, createReadStream, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { fsyncFileOrDir } from "@orca-board/host-runtime";

const STAGING_DIR_NAME = ".incoming";
/** The shape of the ids this module's caller generates; nothing else is ever turned into a path or removed. */
const ARTIFACT_ID_PATTERN = /^[0-9a-f]{32}$/u;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

interface WrittenContent {
  readonly sizeBytes: number;
  readonly sha256: string;
}

/** Whether an error says the path is not there. */
export function isMissingFileError(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

/** `chmod` as well as `mode`, so that the process umask has no say. */
function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: DIR_MODE });
  chmodSync(path, DIR_MODE);
}

/** Returns the number of bytes written; throws as soon as `content` passes `maxBytes`. */
async function writePrivateFile(path: string, content: AsyncIterable<Uint8Array>, maxBytes: number): Promise<WrittenContent> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  const handle = await open(path, "wx", FILE_MODE);
  try {
    await handle.chmod(FILE_MODE);
    for await (const chunk of content) {
      sizeBytes += chunk.byteLength;
      if (sizeBytes > maxBytes) throw new Error("artifact content is larger than the space reserved for it");
      hash.update(chunk);
      await handle.writeFile(chunk);
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  return { sizeBytes, sha256: hash.digest("hex") };
}

/** Entries of `dir` split into the folders named like an id and everything else. A missing `dir` is empty. */
function scanDir(dir: string): { readonly ids: readonly string[]; readonly foreign: readonly string[] } {
  const ids: string[] = [];
  const foreign: string[] = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      (entry.isDirectory() && ARTIFACT_ID_PATTERN.test(entry.name) ? ids : foreign).push(entry.name);
    }
  } catch (err: unknown) {
    if (!isMissingFileError(err)) throw err;
  }
  return { ids, foreign };
}

/** The bytes of the artifacts on disk: `<root>/<id>/<n>`, staged under `<root>/.incoming/<id>/`. */
export class ArtifactFiles {
  private readonly rootDir: string;
  private readonly stagingDir: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.stagingDir = join(rootDir, STAGING_DIR_NAME);
  }

  /** Writes the contents to the staging folder as files 1, 2, …; `maxBytes` is for all of them together. */
  async stage(id: string, contents: readonly AsyncIterable<Uint8Array>[], maxBytes: number): Promise<readonly WrittenContent[]> {
    const dir = join(this.stagingDir, id);
    for (const path of [this.rootDir, this.stagingDir, dir]) ensurePrivateDir(path);
    const written: WrittenContent[] = [];
    let left = maxBytes;
    for (const [index, content] of contents.entries()) {
      const file = await writePrivateFile(join(dir, String(index + 1)), content, left);
      left -= file.sizeBytes;
      written.push(file);
    }
    fsyncFileOrDir(dir, true);
    return written;
  }

  /** Moves a staged folder to its final place in one step. */
  publish(id: string): void {
    renameSync(join(this.stagingDir, id), join(this.rootDir, id));
    fsyncFileOrDir(this.rootDir, true);
  }

  /** Removes an artifact's folder, staged or published. */
  remove(id: string): void {
    for (const dir of [this.stagingDir, this.rootDir]) rmSync(join(dir, id), { recursive: true, force: true });
  }

  hasFiles(id: string, count: number): boolean {
    return Array.from({ length: count }, (_, index) => join(this.rootDir, id, String(index + 1)))
      .every((path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true);
  }

  /** Opens before returning, so a file that is gone fails here and not while it is being read. */
  read(id: string, index: number): Readable {
    const path = join(this.rootDir, id, String(index));
    const fd = openSync(path, "r");
    try {
      return createReadStream(path, { fd });
    } catch (err: unknown) {
      closeSync(fd);
      throw err;
    }
  }

  /** Published folders, and what else lies next to them. */
  listPublished(): ReturnType<typeof scanDir> {
    const { ids, foreign } = scanDir(this.rootDir);
    return { ids, foreign: foreign.filter((name) => name !== STAGING_DIR_NAME) };
  }

  listStaged(): ReturnType<typeof scanDir> {
    return scanDir(this.stagingDir);
  }
}
