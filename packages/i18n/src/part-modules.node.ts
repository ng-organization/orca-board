import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { MessagePartModule } from "./message-parts.ts";
import { SUPPORTED_LOCALES } from "./types.ts";

/**
 * Same filter as `part-modules.ts` in packages/host-runtime and the patterns in
 * part-modules.bundled.ts. This package cannot import host-runtime, so it keeps its own copy.
 */
const TEST_OR_FIXTURE_FILE_NAME = /\.test\.|-test-fixture\.|\.(?:integration|e2e)-helper\./u;

const requireModule = createRequire(import.meta.url);

/**
 * Loads every `*.part.ts` placed directly in the two locale directories, ordered by relative path.
 * Synchronous, so that this package can still be loaded with `require()`.
 */
export function loadMessagePartModules(packageDir: string): readonly MessagePartModule[] {
  const files = SUPPORTED_LOCALES.flatMap((locale) =>
    readdirSync(join(packageDir, locale), { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() && entry.name.endsWith(".part.ts") && !TEST_OR_FIXTURE_FILE_NAME.test(entry.name),
      )
      .map((entry) => `${locale}/${entry.name}`),
  ).sort();
  return files.map((file) => {
    try {
      const module: unknown = requireModule(join(packageDir, file));
      return { file, module };
    } catch (err: unknown) {
      throw new Error(`Failed to load message part ${file}: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  });
}

export const messagePartModules: readonly MessagePartModule[] = loadMessagePartModules(
  join(import.meta.dirname, ".."),
);
