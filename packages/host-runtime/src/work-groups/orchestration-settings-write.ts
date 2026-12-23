import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { open, readFile, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { ORCHESTRATION_OVERRIDE_FILE_NAME } from "../config/orchestration-config.ts";
import { fsyncFileOrDir } from "../files/atomic-fs.ts";
import { errorCodeOf, realOverrideFilePath } from "./orchestration-settings-load.ts";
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
  notRestored: SettingsWriteFailed["notRestored"];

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

/** Any system error counts: its text carries a path, so it must not leave as it is. Other errors are bugs and give `null`. */
export function writeFailureOf(err: unknown): SettingsWriteFailed | null {
  if (!(err instanceof StepFailure)) {
    const errorCode = errorCodeOf(err);
    return errorCode === null ? null : { ok: false, code: "WRITE_FAILED", step: "write", errorCode };
  }
  const { step, errorCode, notRestored } = err;
  return { ok: false, code: "WRITE_FAILED", step, errorCode, ...(notRestored !== undefined ? { notRestored } : {}) };
}

/** For clean-up that must not hide the result of the edit or stop the clean-up after it. */
export function attempt(action: () => void): boolean {
  try {
    action();
    return true;
  } catch (err: unknown) {
    if (errorCodeOf(err) === null) throw err;
    return false;
  }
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
  readonly original: string | null;
  /** Set once the new content is in place. */
  restore: (() => void) | null;
  /** The copy of the original: removed only when the original itself is back. */
  backupPath: string | null;
  /** Each runs even when the others fail. */
  readonly cleanUps: (() => void)[];
}

async function keepBackup(transaction: EditTransaction, stateDir: string, at: string, original: string): Promise<{ readonly file: string; readonly path: string }> {
  const file = `orchestration-${at.replaceAll(/[:.]/gu, "-")}-${randomBytes(4).toString("hex")}.toml`;
  const path = join(stateDir, BACKUPS_DIR_NAME, file);
  await runWriteStep("backup", async () => {
    mkdirSync(join(stateDir, BACKUPS_DIR_NAME), { recursive: true, mode: 0o700 });
    transaction.backupPath = path;
    await transaction.files.writeFile(path, original);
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
async function replaceFile(transaction: EditTransaction, text: string): Promise<() => void> {
  const { files, target, original, cleanUps } = transaction;
  const directory = dirname(target);
  const temporary = join(directory, `${TEMPORARY_PREFIX}${randomBytes(5).toString("hex")}.tmp`);
  const previous = `${temporary}.previous`;
  const removePrevious = (): void => { rmSync(previous, { force: true }); };
  cleanUps.push(() => { rmSync(temporary, { force: true }); }, removePrevious);
  await runWriteStep("write", async () => {
    removeLeftovers(directory);
    if (original !== null) {
      copyFileSync(target, previous);
      fsyncFileOrDir(previous, false);
    }
    await files.writeFile(temporary, text);
  });
  if ((await runWriteStep("verify", () => files.readFile(temporary))) !== text) throw new StepFailure("verify", null);
  await runWriteStep("rename", () => files.rename(temporary, target));
  transaction.restore = () => {
    if (original === null) rmSync(target, { force: true });
    else if (!attempt(() => { renameSync(previous, target); })) writeFileSync(target, original, "utf8");
  };
  await runWriteStep("rename", () => { fsyncFileOrDir(directory, true); });
  return removePrevious;
}

async function appendHistory({ files, cleanUps }: EditTransaction, stateDir: string, entry: object): Promise<void> {
  await runWriteStep("record", async () => {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const history = join(stateDir, HISTORY_FILE_NAME);
    const size = existsSync(history) ? statSync(history).size : null;
    // A process killed while recording leaves half a line: end it, so that this record stays readable.
    const endHalfLine = size !== null && size > 0 && readFileSync(history).at(-1) !== 0x0a ? "\n" : "";
    cleanUps.push(() => {
      if (size === null) rmSync(history, { force: true });
      else truncateSync(history, size);
    });
    await files.appendFile(history, `${endHalfLine}${JSON.stringify(entry)}\n`);
  });
}

/** Puts the original back before anything else, so that no other failure can get in the way. */
function rollBack({ restore, backupPath, cleanUps }: EditTransaction): SettingsWriteFailed["notRestored"] {
  const restored = restore === null || attempt(restore);
  for (const cleanUp of cleanUps) attempt(cleanUp);
  if (!restored) return { backupFile: backupPath === null ? null : basename(backupPath) };
  if (backupPath !== null) attempt(() => { rmSync(backupPath, { force: true }); });
  return undefined;
}

/** Backs up, replaces and records, in that order. A failure at any step puts everything back as it was. */
export async function writeSettingsEdit(options: EditOrchestrationSettingsOptions, original: string | null, plan: SettingsEditPlan): Promise<SettingsEdited> {
  const { stateDir, actor } = options;
  const { version, changes } = plan;
  const at = (options.now?.() ?? new Date()).toISOString();
  const transaction: EditTransaction = {
    files: { ...REAL_FILE_ACTIONS, ...options.fileActions }, target: realOverrideFilePath(options), original, restore: null, backupPath: null, cleanUps: [],
  };
  try {
    const backup = original === null ? null : await keepBackup(transaction, stateDir, at, original);
    const removePrevious = await replaceFile(transaction, plan.text);
    await appendHistory(transaction, stateDir, { at, actor, changes, backupFile: backup?.file ?? null });
    attempt(removePrevious);
    return { ok: true, version, changes, backupFile: backup?.file ?? null, backupPathLocalOnly: backup?.path ?? null };
  } catch (err: unknown) {
    const notRestored = rollBack(transaction);
    if (err instanceof StepFailure) err.notRestored = notRestored;
    throw err;
  }
}
