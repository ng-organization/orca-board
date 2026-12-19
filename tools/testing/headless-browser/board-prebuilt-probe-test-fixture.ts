// #889 probe shared by the small probe test files next to this one.
// The parent check (board-prebuilt.e2e.test.ts) starts a child `vitest run --project <name>` with TMPDIR pointed at
// a private empty directory and ORCA_TEST_PREBUILT_PROBE_OUT pointed at a report directory. Each probe test then
// writes what its worker saw: the ORCA_TEST_PREBUILT_BOARD_DIST value, and every directory under tmpdir() that holds
// an index.html (a built board). On a normal run the report variable is not set and nothing is written or scanned.
import { readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const PREBUILT_BOARD_DIST_ENV = "ORCA_TEST_PREBUILT_BOARD_DIST";
export const PREBUILT_PROBE_OUT_ENV = "ORCA_TEST_PREBUILT_PROBE_OUT";
const MAX_SCAN_DEPTH = 8;

export const PrebuiltProbeReportSchema = z.object({
  dist: z.string().nullable(),
  tmpRoot: z.string(),
  indexHtmlDirs: z.array(z.string()),
});
export type PrebuiltProbeReport = z.infer<typeof PrebuiltProbeReportSchema>;

function isMissingEntryError(err: unknown): boolean {
  return err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR");
}

/** Every directory under `root` (symlinks not followed) that directly holds an `index.html` file. */
export function findIndexHtmlDirs(root: string, depth = 0): string[] {
  if (depth > MAX_SCAN_DEPTH) return [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (err: unknown) {
    if (isMissingEntryError(err)) return [];
    throw err;
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.isFile() && entry.name === "index.html") {
      found.push(root);
    } else if (entry.isDirectory()) {
      found.push(...findIndexHtmlDirs(join(root, entry.name), depth + 1));
    }
  }
  return found;
}

/** Writes `<report dir>/<label>.json` when the parent check asked for it; returns that path, or null on a normal run. */
export function recordPrebuiltBoardProbe(label: string): string | null {
  const outDir = process.env[PREBUILT_PROBE_OUT_ENV];
  if (outDir === undefined || outDir === "") return null;
  const tmpRoot = tmpdir();
  const report: PrebuiltProbeReport = {
    dist: process.env[PREBUILT_BOARD_DIST_ENV] ?? null,
    tmpRoot,
    indexHtmlDirs: findIndexHtmlDirs(tmpRoot),
  };
  const outFile = join(outDir, `${label}.json`);
  writeFileSync(outFile, JSON.stringify(report), "utf8");
  return outFile;
}

/** Where `recordPrebuiltBoardProbe(label)` writes in this process, or null on a normal run. */
export function expectedProbeReportPath(label: string): string | null {
  const outDir = process.env[PREBUILT_PROBE_OUT_ENV];
  return outDir === undefined || outDir === "" ? null : join(outDir, `${label}.json`);
}
