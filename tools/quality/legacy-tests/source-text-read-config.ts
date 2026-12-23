import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Linter } from "eslint";
import { parseLegacyList } from "./legacy-list-file.ts";
import { SOURCE_TEXT_READ_GUARDED_GLOBS, SOURCE_TEXT_READ_LIST } from "./test-file-scope.ts";

/** 读源码规则管哪些文件：存量清单里列着的放过（清单只准变短，由 check:layout 核）；没有清单就一个都不放过。 */
export function createSourceTextReadConfig(repoRoot: string): Linter.Config {
  const listFile = join(repoRoot, SOURCE_TEXT_READ_LIST);
  const legacyReaders = existsSync(listFile)
    ? parseLegacyList(SOURCE_TEXT_READ_LIST, readFileSync(listFile, "utf8"))
    : [];
  return {
    files: [...SOURCE_TEXT_READ_GUARDED_GLOBS],
    ignores: [...legacyReaders],
    rules: {
      "orca/no-source-text-read-in-test": "error",
    },
  };
}
