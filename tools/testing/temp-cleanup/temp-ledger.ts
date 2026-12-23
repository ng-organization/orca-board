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

// 记账的总入口。测试起的每个 Node 子进程都经 NODE_OPTIONS=--require 预加载本文件，加载即接上账；
// 所以要保持轻，这里和它引的文件只许用 Node 自带的模块。

function hookOnce(): void {
  const state = recorderState();
  if (state.hooked || state.runs.length === 0) return;
  state.hooked = true;
  installFsHooks();
  installProcessHooks();
  // 具名导入（import { mkdirSync } from "node:fs"）也换成挂过钩的。
  syncBuiltinESMExports();
}

/** 按环境变量接上起这个进程的那几次运行的账；没有就什么都不做。 */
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

/** 主进程开一本新账，并让自己和之后起的子进程都往里记。 */
export function openTempLedger(run: TempLedgerRun): void {
  createLedgerFile(run.runRoot);
  addRun(run);
  hookOnce();
}

/** 初始化半路失败时用：不再往这本账里记。 */
export function leaveTempLedger(runRoot: string): void {
  removeRun(runRoot);
}

/** 收尾：停记，读出本次运行建过的条目（解开符号链接后的完整路径）。 */
export function closeTempLedger(runRoot: string): ReadonlySet<string> {
  removeRun(runRoot);
  return closeAndReadLedger(runRoot);
}

joinTempLedgersFromEnv();
