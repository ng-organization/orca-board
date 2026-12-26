import { syncBuiltinESMExports } from "node:module";
import { installFsHooks } from "./temp-ledger-hooks-fs.ts";
import { installProcessHooks } from "./temp-ledger-hooks-process.ts";
import {
  TEMP_LEDGER_ENV,
  addRun,
  closeAndReadLedger,
  createLedgerFile,
  decodeRuns,
  recorderState,
  removeRun,
  type TempLedgerRun,
} from "./temp-ledger-recorder.ts";


function hookOnce(): void {
  const state = recorderState();
  if (state.hooked || state.runs.length === 0) return;
  state.hooked = true;
  installFsHooks();
  installProcessHooks();
  syncBuiltinESMExports();
}

function joinTempLedgersFromEnv(): void {
  const raw = process.env[TEMP_LEDGER_ENV];
  if (raw === undefined || raw === "") return;
  for (const run of decodeRuns(raw)) addRun(run);
  hookOnce();
}

export function assertTempLedgerJoined(runRoot: string): void {
  if (!recorderState().runs.some((run) => run.runRoot === runRoot)) {
    throw new Error(`Test temp ledger is not active for this run (${runRoot}): its leaks could not be told apart from other runs.`);
  }
}

export function openTempLedger(run: TempLedgerRun): void {
  createLedgerFile(run.runRoot);
  addRun(run);
  hookOnce();
}

export function leaveTempLedger(runRoot: string): void {
  removeRun(runRoot);
}

export function closeTempLedger(runRoot: string): ReadonlySet<string> {
  removeRun(runRoot);
  return closeAndReadLedger(runRoot);
}

joinTempLedgersFromEnv();
