import { access, readFile, realpath, stat } from "node:fs/promises";
import { resolveSystemHomeDir } from "@orca-board/host-runtime";
import { assertOwnerCopyAllowed } from "./owner-copy-guard.ts";

export { resolveSystemHomeDir };

export interface FileIdentity {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
}

export type ReadFileOutcome =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly kind: "not_found" | "fs_error"; readonly code: string };

export type RealPathOutcome =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly kind: "not_found" | "fs_error"; readonly code: string };

export type StatFileOutcome =
  | { readonly ok: true; readonly identity: FileIdentity; readonly isFile: boolean }
  | { readonly ok: false; readonly kind: "not_found" | "fs_error"; readonly code: string };

export function extractFsErrorCode(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = err.code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "UNKNOWN";
}

export function isMissingFsErrorCode(code: string): boolean {
  return code === "ENOENT" || code === "ENOTDIR";
}

function classifyFsFailure(err: unknown): {
  readonly ok: false;
  readonly kind: "not_found" | "fs_error";
  readonly code: string;
} {
  const code = extractFsErrorCode(err);
  return {
    ok: false,
    kind: isMissingFsErrorCode(code) ? "not_found" : "fs_error",
    code,
  };
}

export async function defaultReadFileOutcome(
  filePath: string,
): Promise<ReadFileOutcome> {
  assertOwnerCopyAllowed({ files: [filePath] });
  try {
    return { ok: true, text: await readFile(filePath, "utf8") };
  } catch (err: unknown) {
    return classifyFsFailure(err);
  }
}

export async function defaultRealPathOutcome(
  filePath: string,
): Promise<RealPathOutcome> {
  try {
    return { ok: true, path: await realpath(filePath) };
  } catch (err: unknown) {
    return classifyFsFailure(err);
  }
}

export async function defaultStatFileOutcome(
  filePath: string,
): Promise<StatFileOutcome> {
  try {
    const info = await stat(filePath);
    return {
      ok: true,
      identity: { dev: info.dev, ino: info.ino },
      isFile: info.isFile(),
    };
  } catch (err: unknown) {
    return classifyFsFailure(err);
  }
}

async function checkFileAccessOutcome(
  filePath: string,
): Promise<
  | { readonly ok: true }
  | { readonly ok: false; readonly kind: "not_found" | "fs_error"; readonly code: string }
> {
  try {
    await access(filePath);
    return { ok: true };
  } catch (err: unknown) {
    return classifyFsFailure(err);
  }
}

export async function defaultFileExists(filePath: string): Promise<boolean> {
  const outcome = await checkFileAccessOutcome(filePath);
  return outcome.ok;
}
