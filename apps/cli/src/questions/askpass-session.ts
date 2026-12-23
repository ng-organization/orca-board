import { constants } from "node:fs";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ErrorParamsSchema, parseJson } from "@orca-board/contract";
import { shellSingleQuote } from "@orca-board/host-runtime";
import { z } from "zod";
import { extractFsErrorCode, isMissingFsErrorCode } from "../shared/fs-defaults.ts";
import { AskpassError, isAskpassFailureKind } from "./askpass-failure.ts";

/** Set only by the generated script, so the target command never sees it. Holds a path, not the token. */
export const ASKPASS_SESSION_ENV = "ORCA_ASKPASS_SESSION";

const SESSION_FILE_NAME = "session.json";
const HELPER_FAILURE_FILE_NAME = "helper-failure.json";

const AskpassSessionSchema = z.strictObject({
  socketPath: z.string().min(1),
  sessionToken: z.string().min(1),
});
export type AskpassSession = z.infer<typeof AskpassSessionSchema>;

const HelperFailureSchema = z.strictObject({
  kind: z.string().refine(isAskpassFailureKind),
  params: ErrorParamsSchema,
});

function renderHelperScript(helperCommand: readonly string[], sessionPath: string): string {
  return [
    "#!/bin/sh",
    `export ${ASKPASS_SESSION_ENV}=${shellSingleQuote(sessionPath)}`,
    `exec ${helperCommand.map((part) => shellSingleQuote(part)).join(" ")} -- "$1"`,
    "",
  ].join("\n");
}

export interface AskpassSessionDir {
  readonly scriptPath: string;
  /** Why the most recent helper run delivered no password, or null when it did or never ran. */
  readonly readHelperFailure: () => Promise<AskpassError | null>;
}

/** Runs `use` with a private (0700) directory that is removed however `use` ends. */
export async function withAskpassSessionDir<T>(
  session: AskpassSession,
  helperCommand: readonly string[],
  use: (dir: AskpassSessionDir) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "orca-askpass-"));
  try {
    const sessionPath = join(dir, SESSION_FILE_NAME);
    const scriptPath = join(dir, "askpass.sh");
    await writeFile(sessionPath, JSON.stringify(session), { mode: 0o600, flag: "wx" });
    await writeFile(scriptPath, renderHelperScript(helperCommand, sessionPath), { mode: 0o700, flag: "wx" });
    return await use({ scriptPath, readHelperFailure: () => readHelperFailure(sessionPath) });
  } finally {
    // A helper that is still shutting down may write its note while the directory is being removed.
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Reads the session file, refusing links and files other users own or can access. */
export async function readAskpassSession(sessionPath: string): Promise<AskpassSession> {
  try {
    const handle = await open(sessionPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
        throw new AskpassError("session_missing");
      }
      return parseJson(await handle.readFile("utf8"), AskpassSessionSchema);
    } finally {
      await handle.close();
    }
  } catch (err: unknown) {
    throw err instanceof AskpassError ? err : new AskpassError("session_missing");
  }
}

/** Leaves the failure next to the session file so the initiating command can explain it. */
export async function recordHelperFailure(sessionPath: string, failure: AskpassError): Promise<void> {
  const note = JSON.stringify({ kind: failure.kind, params: failure.params });
  try {
    await writeFile(join(dirname(sessionPath), HELPER_FAILURE_FILE_NAME), note, { mode: 0o600 });
  } catch (err: unknown) {
    // The initiating command has already ended and removed the directory: nobody is left to tell.
    if (!isMissingFsErrorCode(extractFsErrorCode(err))) throw err;
  }
}

export async function clearHelperFailure(sessionPath: string): Promise<void> {
  await rm(join(dirname(sessionPath), HELPER_FAILURE_FILE_NAME), { force: true });
}

async function readHelperFailure(sessionPath: string): Promise<AskpassError | null> {
  try {
    const text = await readFile(join(dirname(sessionPath), HELPER_FAILURE_FILE_NAME), "utf8");
    const note = parseJson(text, HelperFailureSchema);
    return new AskpassError(note.kind, note.params);
  } catch (err: unknown) {
    if (isMissingFsErrorCode(extractFsErrorCode(err))) return null;
    throw err;
  }
}
