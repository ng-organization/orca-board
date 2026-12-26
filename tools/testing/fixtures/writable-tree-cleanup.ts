import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";

function isMissingEntryError(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

export async function makeTreeWritable(target: string): Promise<void> {
  let entries: string[];
  try {
    if (!(await lstat(target)).isDirectory()) {
      return;
    }
    await chmod(target, 0o700);
    entries = await readdir(target);
  } catch (err: unknown) {
    if (isMissingEntryError(err)) {
      return;
    }
    throw err;
  }
  for (const entry of entries) {
    await makeTreeWritable(join(target, entry));
  }
}

export async function removeReadOnlyTree(target: string, allowedPrefix: string): Promise<void> {
  if (!isAbsolute(target) || !basename(target).startsWith(allowedPrefix)) {
    return;
  }
  await makeTreeWritable(target);
  await rm(target, { recursive: true, force: true });
}
