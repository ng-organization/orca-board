import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseJson } from "@orca-board/contract";
import { fsyncFileOrDir } from "@orca-board/host-runtime";
import { z } from "zod";
import { isEnoentError } from "../check-shared.ts";

const ScriptStampSchema = z.object({ lines: z.number().int().nonnegative(), sha256: z.string() });

const RecordSchema = z.object({
  version: z.literal(1),
  /** 上次每周检查：什么时候、当时每个脚本多少行、什么内容。 */
  lastAudit: z.object({ at: z.iso.datetime(), scripts: z.record(z.string(), ScriptStampSchema) }).nullable(),
  /** 上次查完以后，什么时候提过「没配目录」；查过一次就清掉。 */
  noticeAt: z.iso.datetime().nullable(),
});

export type ScriptAuditRecord = z.infer<typeof RecordSchema>;
export type ScriptStamp = z.infer<typeof ScriptStampSchema>;

const EMPTY_RECORD: ScriptAuditRecord = { version: 1, lastAudit: null, noticeAt: null };

export interface LoadedRecord {
  readonly record: ScriptAuditRecord;
  readonly damaged: boolean;
}

/** 记录坏了就当没有上次记录，不然每周那次永远查不成，也没机会写一份好的。 */
export async function loadRecord(file: string): Promise<LoadedRecord> {
  try {
    return { record: parseJson(await readFile(file, "utf8"), RecordSchema), damaged: false };
  } catch (err: unknown) {
    if (isEnoentError(err)) return { record: EMPTY_RECORD, damaged: false };
    if (err instanceof SyntaxError || err instanceof z.ZodError) return { record: EMPTY_RECORD, damaged: true };
    throw err;
  }
}

/** 先写旁边的临时文件再换过去，权限只给自己。 */
export async function writePrivateFile(file: string, content: string): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpFile = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmpFile, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fsyncFileOrDir(tmpFile, false);
    await rename(tmpFile, file);
  } catch (err: unknown) {
    await rm(tmpFile, { force: true });
    throw err;
  }
}
