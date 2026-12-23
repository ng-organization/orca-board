import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MachineCodeSchema, parseJson, type MachineCode } from "@orca-board/contract";
import { z } from "zod";
import type { ServerLogger } from "./logger.ts";

export const PLAIN_FOLDER_ARCHIVE_FILE_NAME = "plain-folders.json";
const MAX_FOLDERS = 500;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** A folder confirmed again within this time is not written again. */
const REWRITE_AFTER_MS = 24 * 60 * 60 * 1000;

const ArchiveSchema = z.object({
  version: z.literal(1),
  folders: z.array(z.object({
    machineCode: MachineCodeSchema,
    cwd: z.string().min(1),
    checkedAtMs: z.number(),
  })),
});
type ArchivedFolder = z.infer<typeof ArchiveSchema>["folders"][number];

export interface MachineFolder {
  readonly machineCode: MachineCode;
  readonly cwd: string;
}

/**
 * Folders last seen outside any git repository. Kept apart from the project resolution cache,
 * which older versions read and which only knows repositories.
 */
export interface PlainFolderArchive {
  list(): readonly MachineFolder[];
  has(folder: MachineFolder): boolean;
  add(folder: MachineFolder): void;
  remove(folder: MachineFolder): void;
}

export function machineFolderKey({ machineCode, cwd }: MachineFolder): string {
  return `${machineCode}::${cwd}`;
}

function errorCodeOf(err: unknown): string {
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : "UNKNOWN";
}

/** An unreadable or damaged file counts as nothing stored: the folders are simply asked again. */
function readArchive(filePath: string, logger: Pick<ServerLogger, "warn">): readonly ArchivedFolder[] {
  let stored: readonly ArchivedFolder[] = [];
  try {
    stored = parseJson(readFileSync(filePath, "utf8"), ArchiveSchema).folders;
  } catch (err: unknown) {
    const errorCode = errorCodeOf(err);
    if (errorCode !== "ENOENT") logger.warn("plain_folder_archive_error", { op: "read", errorCode });
  }
  return stored;
}

function removeTempFile(tempPath: string, logger: Pick<ServerLogger, "warn">): void {
  try {
    rmSync(tempPath, { force: true });
  } catch (err: unknown) {
    logger.warn("plain_folder_archive_error", { op: "cleanup", errorCode: errorCodeOf(err) });
  }
}

export function createPlainFolderArchive(
  filePath: string,
  logger: Pick<ServerLogger, "warn">,
  now: () => number,
): PlainFolderArchive {
  const folders = new Map<string, ArchivedFolder>();

  const dropOld = (): void => {
    const newestFirst = [...folders].sort(([, a], [, b]) => b.checkedAtMs - a.checkedAtMs);
    newestFirst.forEach(([key, { checkedAtMs }], index) => {
      if (index >= MAX_FOLDERS || now() - checkedAtMs > MAX_AGE_MS) folders.delete(key);
    });
  };

  const save = (): void => {
    dropOld();
    const tempPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      writeFileSync(tempPath, `${JSON.stringify({ version: 1, folders: [...folders.values()] })}\n`, { mode: 0o600 });
      renameSync(tempPath, filePath);
    } catch (err: unknown) {
      logger.warn("plain_folder_archive_error", { op: "write", errorCode: errorCodeOf(err) });
      removeTempFile(tempPath, logger);
    }
  };

  for (const folder of readArchive(filePath, logger)) folders.set(machineFolderKey(folder), folder);
  dropOld();

  return {
    list: () => [...folders.values()],
    has: (folder) => folders.has(machineFolderKey(folder)),
    add({ machineCode, cwd }): void {
      const key = machineFolderKey({ machineCode, cwd });
      const checkedAtMs = now();
      const known = folders.get(key);
      if (known !== undefined && checkedAtMs - known.checkedAtMs < REWRITE_AFTER_MS) return;
      folders.set(key, { machineCode, cwd, checkedAtMs });
      save();
    },
    remove(folder): void {
      if (folders.delete(machineFolderKey(folder))) save();
    },
  };
}
