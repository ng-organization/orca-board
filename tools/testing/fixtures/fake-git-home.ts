import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/** 空值会把系统级等前面配过的 `credential.helper` 清空；写在假主目录的 `.gitconfig` 里不受环境变量清理影响。 */
const EMPTY_CREDENTIAL_HELPER_BLOCK = "[credential]\n\thelper =\n";

function formatFakeGitConfig(extra?: string): string {
  if (extra === undefined || extra.length === 0) return EMPTY_CREDENTIAL_HELPER_BLOCK;
  return `${EMPTY_CREDENTIAL_HELPER_BLOCK}${extra.endsWith("\n") ? extra : `${extra}\n`}`;
}

/** 写入假主目录 `.gitconfig`：一律在最前面清空 `credential.helper`，再原样附上传入的内容。 */
export async function writeFakeGitConfig(homeDir: string, extra?: string): Promise<string> {
  const configPath = join(homeDir, ".gitconfig");
  await writeFile(configPath, formatFakeGitConfig(extra), "utf8");
  return configPath;
}

/** 同步版本，供同步夹具和 `beforeEach` 使用。 */
export function writeFakeGitConfigSync(homeDir: string, extra?: string): string {
  const configPath = join(homeDir, ".gitconfig");
  writeFileSync(configPath, formatFakeGitConfig(extra), "utf8");
  return configPath;
}
