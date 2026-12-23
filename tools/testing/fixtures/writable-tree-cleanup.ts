import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";

function isMissingEntryError(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

/**
 * 递归为目录树恢复属主写权限（跳过符号链接和硬链接，忽略并发消失的 ENOENT 项），
 * 避免 POSIX 下 `rm({ recursive: true, force: true })` 删除只读目录（0o555）时触发 EACCES。
 */
export async function makeTreeWritable(target: string): Promise<void> {
  let info;
  try {
    info = await lstat(target);
  } catch (err: unknown) {
    if (isMissingEntryError(err)) {
      return;
    }
    throw err;
  }
  if (info.isSymbolicLink()) {
    return;
  }
  if (info.isDirectory()) {
    await chmod(target, 0o700);
    const entries = await readdir(target);
    for (const entry of entries) {
      await makeTreeWritable(join(target, entry));
    }
    return;
  }
  // 硬链接跟外面的原文件共用权限，改了会伤到原文件；删它只要上级目录可写。
  if (info.isFile() && info.nlink === 1) {
    await chmod(target, 0o600);
  }
}

/**
 * 核对绝对路径与目录名前缀后，先恢复只读子树写权限再递归删除。
 */
export async function removeReadOnlyTree(target: string, allowedPrefix: string): Promise<void> {
  if (!isAbsolute(target) || !basename(target).startsWith(allowedPrefix)) {
    return;
  }
  await makeTreeWritable(target);
  await rm(target, { recursive: true, force: true });
}
