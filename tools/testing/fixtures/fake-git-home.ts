import { readFileSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** 空值会把系统级等前面配过的 `credential.helper` 清空；写在假主目录的 `.gitconfig` 里不受环境变量清理影响。 */
const EMPTY_CREDENTIAL_HELPER_BLOCK = "[credential]\n\thelper =\n";
const EMPTY_CREDENTIAL_HELPER_RE = /^\[credential\][^\S\n]*\n(?:[^\[]*\n)*?[ \t]*helper[ \t]*=[ \t]*$/mu;

function isEnoent(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

function mergeFakeGitConfig(existing: string, extra?: string): string {
  const body = extra !== undefined ? extra : existing;
  if (EMPTY_CREDENTIAL_HELPER_RE.test(body)) {
    return body.endsWith("\n") ? body : `${body}\n`;
  }
  if (body.length === 0) return EMPTY_CREDENTIAL_HELPER_BLOCK;
  return `${EMPTY_CREDENTIAL_HELPER_BLOCK}${body.endsWith("\n") ? body : `${body}\n`}`;
}

/** 写入或合并假主目录 `.gitconfig`：保留已有或传入的内容，并确保清空 `credential.helper`。 */
export async function writeFakeGitConfig(homeDir: string, extra?: string): Promise<string> {
  const configPath = join(homeDir, ".gitconfig");
  let existing = "";
  if (extra === undefined) {
    try {
      existing = await readFile(configPath, "utf8");
    } catch (err: unknown) {
      if (!isEnoent(err)) throw err;
    }
  }
  const merged = mergeFakeGitConfig(existing, extra);
  await writeFile(configPath, merged, "utf8");
  return configPath;
}

/** 同步版本，供同步夹具和 `beforeEach` 使用。 */
export function writeFakeGitConfigSync(homeDir: string, extra?: string): string {
  const configPath = join(homeDir, ".gitconfig");
  let existing = "";
  if (extra === undefined) {
    try {
      existing = readFileSync(configPath, "utf8");
    } catch (err: unknown) {
      if (!isEnoent(err)) throw err;
    }
  }
  const merged = mergeFakeGitConfig(existing, extra);
  writeFileSync(configPath, merged, "utf8");
  return configPath;
}
