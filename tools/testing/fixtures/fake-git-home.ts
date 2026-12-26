import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

// https://git-scm.com/docs/gitcredentials
const EMPTY_CREDENTIAL_HELPER_BLOCK = "[credential]\n\thelper =\n";

function formatFakeGitConfig(extra?: string): string {
  if (extra === undefined || extra.length === 0) return EMPTY_CREDENTIAL_HELPER_BLOCK;
  return `${EMPTY_CREDENTIAL_HELPER_BLOCK}${extra.endsWith("\n") ? extra : `${extra}\n`}`;
}

export async function writeFakeGitConfig(homeDir: string, extra?: string): Promise<string> {
  const configPath = join(homeDir, ".gitconfig");
  await writeFile(configPath, formatFakeGitConfig(extra), "utf8");
  return configPath;
}

export function writeFakeGitConfigSync(homeDir: string, extra?: string): string {
  const configPath = join(homeDir, ".gitconfig");
  writeFileSync(configPath, formatFakeGitConfig(extra), "utf8");
  return configPath;
}
