import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync } from "node:fs";
import { open, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { ORCHESTRATION_OVERRIDE_FILE_NAME } from "../config/orchestration-config.ts";
import { fsyncFileOrDir } from "../files/atomic-fs.ts";
import { errorCodeOf, overrideFilePath } from "./orchestration-settings-load.ts";
import type { SettingsEditPlan } from "./orchestration-settings-plan.ts";
import type {
  EditOrchestrationSettingsOptions,
  OrchestrationSettingsFileActions,
  SettingsEdited,
  SettingsWriteFailed,
  SettingsWriteStep,
} from "./orchestration-settings-types.ts";

const BACKUPS_DIR_NAME = "orchestration-backups";
const HISTORY_FILE_NAME = "orchestration-history.jsonl";
const TEMPORARY_PREFIX = `.${ORCHESTRATION_OVERRIDE_FILE_NAME}.edit-`;

class StepFailure extends Error {
  readonly step: SettingsWriteStep;
  readonly errorCode: string | null;

  constructor(step: SettingsWriteStep, errorCode: string | null, cause?: Error) {
    super(`editing orchestration settings failed at step "${step}"`, { cause });
    this.name = "StepFailure";
    this.step = step;
    this.errorCode = errorCode;
  }
}

/** Keeps only the error code: file system errors carry absolute paths. */
export async function runWriteStep<T>(step: SettingsWriteStep, action: () => T | Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (err: unknown) {
    if (!(err instanceof Error)) throw err;
    throw new StepFailure(step, errorCodeOf(err), err);
  }
}

export function writeFailureOf(err: unknown): SettingsWriteFailed | null {
  return err instanceof StepFailure ? { ok: false, code: "WRITE_FAILED", step: err.step, errorCode: err.errorCode } : null;
}

async function writeDurably(path: string, text: string, flags: "wx" | "a"): Promise<void> {
  const file = await open(path, flags, 0o600);
  try {
    await file.writeFile(text, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
}

const REAL_FILE_ACTIONS: OrchestrationSettingsFileActions = {
  writeFile: (path, text) => writeDurably(path, text, "wx"),
  readFile: (path) => readFile(path, "utf8"),
  rename,
  appendFile: (path, text) => writeDurably(path, text, "a"),
};

interface EditTransaction {
  readonly files: OrchestrationSettingsFileActions;
  readonly target: string;
  /** Run in reverse order when a later step fails. */
  readonly undo: (() => void)[];
}

async function keepBackup({ files, undo }: EditTransaction, stateDir: string, at: string, original: string): Promise<{ readonly file: string; readonly path: string }> {
  const file = `orchestration-${at.replaceAll(/[:.]/gu, "-")}-${randomBytes(4).toString("hex")}.toml`;
  const path = join(stateDir, BACKUPS_DIR_NAME, file);
  await runWriteStep("backup", async () => {
    mkdirSync(join(stateDir, BACKUPS_DIR_NAME), { recursive: true, mode: 0o700 });
    undo.push(() => { rmSync(path, { force: true }); });
    await files.writeFile(path, original);
  });
  return { file, path };
}

/** Only the lock holder writes temporary files, so any found here were left by a killed process. */
function removeLeftovers(configDir: string): void {
  for (const name of readdirSync(configDir)) {
    if (name.startsWith(TEMPORARY_PREFIX)) rmSync(join(configDir, name), { force: true });
  }
}

/**
 * Swaps the new content in. The previous file is copied next to it first: putting it back is then a rename, which still works
 * when the disk is full. Returns the clean-up to run once the edit is final.
 */
async function replaceFile({ files, target, undo }: EditTransaction, configDir: string, text: string, hadFile: boolean): Promise<() => void> {
  const temporary = join(configDir, `${TEMPORARY_PREFIX}${randomBytes(5).toString("hex")}.tmp`);
  const previous = `${temporary}.previous`;
  const removePrevious = (): void => { rmSync(previous, { force: true }); };
  undo.push(() => { rmSync(temporary, { force: true }); }, removePrevious);
  await runWriteStep("write", async () => {
    removeLeftovers(configDir);
    if (hadFile) {
      copyFileSync(target, previous);
      fsyncFileOrDir(previous, false);
    }
    await files.writeFile(temporary, text);
  });
  if ((await runWriteStep("verify", () => files.readFile(temporary))) !== text) throw new StepFailure("verify", null);
  await runWriteStep("rename", () => files.rename(temporary, target));
  undo.push(() => {
    if (hadFile) renameSync(previous, target);
    else rmSync(target, { force: true });
  });
  await runWriteStep("rename", () => { fsyncFileOrDir(configDir, true); });
  return removePrevious;
}

async function appendHistory({ files, undo }: EditTransaction, stateDir: string, entry: object): Promise<void> {
  await runWriteStep("record", async () => {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const history = join(stateDir, HISTORY_FILE_NAME);
    const size = existsSync(history) ? statSync(history).size : null;
    // A process killed while recording leaves half a line: end it, so that this record stays readable.
    const endHalfLine = size !== null && size > 0 && readFileSync(history).at(-1) !== 0x0a ? "\n" : "";
    undo.push(() => {
      if (size === null) rmSync(history, { force: true });
      else truncateSync(history, size);
    });
    await files.appendFile(history, `${endHalfLine}${JSON.stringify(entry)}\n`);
  });
}

/** Backs up, replaces and records, in that order. A failure at any step puts everything back as it was. */
export async function writeSettingsEdit(options: EditOrchestrationSettingsOptions, original: string | null, plan: SettingsEditPlan): Promise<SettingsEdited> {
  const { configDir, stateDir, actor } = options;
  const { version, changes } = plan;
  const at = (options.now?.() ?? new Date()).toISOString();
  const transaction: EditTransaction = { files: { ...REAL_FILE_ACTIONS, ...options.fileActions }, target: overrideFilePath(options), undo: [] };
  try {
    const backup = original === null ? null : await keepBackup(transaction, stateDir, at, original);
    const removePrevious = await replaceFile(transaction, configDir, plan.text, original !== null);
    await appendHistory(transaction, stateDir, { at, actor, changes, backupFile: backup?.file ?? null });
    removePrevious();
    return { ok: true, version, changes, backupFile: backup?.file ?? null, backupPathLocalOnly: backup?.path ?? null };
  } catch (err: unknown) {
    for (const undoStep of transaction.undo.toReversed()) undoStep();
    throw err;
  }
}
