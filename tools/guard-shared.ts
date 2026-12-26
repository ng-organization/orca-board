import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildScanPayload,
  normalizeLineForScan,
  runGitleaksStdin,
} from "@orca-board/leak-scan";
import { runCliIfMain } from "./quality/check-shared.ts";
import { SCAN_GIT_USAGE, runScanGitCli } from "./guard/scan/scan-git-cli.ts";

export { buildScanPayload, normalizeLineForScan, runGitleaksStdin };
export {
  checkPrivateConfigReadable,
  findRealBinary,
  hasExecutableCommand,
  isExecutableFile,
  verifyGitBinary,
} from "./guard/scan/fs-binary.ts";
export {
  ArgvSchema,
  DEFAULT_FULL_HISTORY_GITLEAKS_TIMEOUT_MS,
  DEFAULT_GIT_GITLEAKS_TIMEOUT_MS,
  MAX_WRAPPER_DEPTH,
  PrePushUpdateSchema,
  formatUnknownError,
  isIgnorableFsProbeError,
  isZeroSha,
  parsePrePushUpdates,
  readStreamToBuffer,
  redactHomePrefix,
  resolvePrivateConfigPath,
  type GitleaksFinding,
  type GitleaksScanOutcome,
  type PrePushUpdate,
  type ScanSourceLine,
} from "./guard/scan/types.ts";
export {
  extractGitCommitFiles,
  extractGitStagedFiles,
  extractPrePushFiles,
  formatFullHistoryNotice,
  parseDiffAddedLines,
  parseDiffEntries,
  scanLinesWithGitleaks,
  scanVirtualFilesWithGitleaks,
} from "./guard/scan/virtual-scan.ts";

const TOOLS_DIR = dirname(fileURLToPath(import.meta.url));

async function runCli(): Promise<void> {
  const [subcmd, ...rest] = process.argv.slice(2);
  if (subcmd !== "scan-git") {
    process.stderr.write(SCAN_GIT_USAGE);
    process.exitCode = 1;
    return;
  }
  process.exitCode = await runScanGitCli(rest, TOOLS_DIR);
}

runCliIfMain(import.meta.url, "防泄露扫描", runCli);
