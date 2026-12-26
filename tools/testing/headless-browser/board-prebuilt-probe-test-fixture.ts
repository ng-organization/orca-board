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

export function expectedProbeReportPath(label: string): string | null {
  const outDir = process.env[PREBUILT_PROBE_OUT_ENV];
  return outDir === undefined || outDir === "" ? null : join(outDir, `${label}.json`);
}
