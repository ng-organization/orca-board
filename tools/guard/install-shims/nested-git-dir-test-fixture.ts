import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

export const REPLACED_NAMES = new Set(["git", "git-push", "git-send-pack", "git-http-push"]);

export async function assertMatchesRealExecPath(targetDir: string, expectedExecPath: string, expectedNames: readonly string[]): Promise<void> {
  const actualNames = (await readdir(targetDir)).sort();
  expect(actualNames).toEqual(expectedNames);
  for (const name of expectedNames) {
    const entryPath = join(targetDir, name);
    const realEntryPath = join(expectedExecPath, name);
    const info = await lstat(entryPath);
    if (REPLACED_NAMES.has(name)) {
      expect(info.isSymbolicLink(), name).toBe(false);
      expect(info.isFile(), name).toBe(true);
      expect((info.mode & 0o111) !== 0, name).toBe(true);
    } else {
      expect(info.isSymbolicLink(), name).toBe(true);
      expect(await realpath(entryPath), name).toBe(await realpath(realEntryPath));
    }
  }
}
