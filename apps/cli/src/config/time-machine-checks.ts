import type { DiagnosticCheckItem } from "@orca-board/contract";
import { CLI_DETAIL_I18N_KEYS, type CliTranslator } from "../shared/messages.ts";
import type { ServicePlatformAdapter } from "../system-service/service-platform.ts";

const CHECK_ID = "time_machine_worktree_exclusion";
const TMUTIL_TIMEOUT_MS = 3_000;

export async function checkTimeMachineWorktreeExclusions(params: {
  readonly adapter: ServicePlatformAdapter;
  readonly parentDirs: readonly string[];
  readonly translator: CliTranslator;
}): Promise<readonly DiagnosticCheckItem[]> {
  if (params.adapter.platform !== "darwin" || params.parentDirs.length === 0) return [];
  const excluded: string[] = [];
  const included: string[] = [];
  const unknown: string[] = [];
  for (const dir of params.parentDirs) {
    const res = await params.adapter.runCommand("tmutil", ["isexcluded", dir], TMUTIL_TIMEOUT_MS);
    if (res.exitCode === 0 && res.stdout.includes("[Excluded]")) excluded.push(dir);
    else if (res.stdout.includes("[Included]")) included.push(dir);
    else unknown.push(dir);
  }
  if (included.length === 0 && unknown.length === 0) {
    return [{
      id: CHECK_ID,
      status: "pass",
      summary: params.translator(CLI_DETAIL_I18N_KEYS.DOCTOR_TM_EXCLUSION_OK, { count: excluded.length }),
      data: { excluded },
    }];
  }
  const needsFix = [...included, ...unknown];
  const commands = needsFix.map((dir) => `tmutil addexclusion ${dir}`).join("; ");
  return [{
    id: CHECK_ID,
    status: "warn",
    summary: params.translator(CLI_DETAIL_I18N_KEYS.DOCTOR_TM_EXCLUSION_WARN, { dirs: needsFix.join(", ") }),
    hint: params.translator(CLI_DETAIL_I18N_KEYS.DOCTOR_TM_EXCLUSION_HINT, { commands }),
    data: { excluded, included, unknown },
  }];
}
