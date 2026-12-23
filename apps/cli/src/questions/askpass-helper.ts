import { isatty } from "node:tty";
import type { CliTranslator } from "../shared/messages.ts";
import { claimAskpassPassword } from "./askpass-connection.ts";
import { AskpassError, buildAskpassFailure, type AskpassCommandResult } from "./askpass-failure.ts";
import {
  ASKPASS_SESSION_ENV,
  clearHelperFailure,
  readAskpassSession,
  recordHelperFailure,
} from "./askpass-session.ts";

const STDOUT_FD = 1;
const NEWLINE = 0x0a;
const CONFIRMATION_PROMPT_KINDS: ReadonlySet<string> = new Set(["confirm", "none"]);
const CONFIRMATION_PROMPT_PATTERN = /yes\/no/iu;

export interface ExecuteAskpassHelperOptions {
  /** Arguments after `askpass --helper`: `-- <prompt>`. */
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly translator?: CliTranslator;
}

function assertPasswordPrompt(prompt: string, promptKind: string | undefined): void {
  if (CONFIRMATION_PROMPT_KINDS.has(promptKind ?? "") || CONFIRMATION_PROMPT_PATTERN.test(prompt)) {
    throw new AskpassError("unsupported_prompt");
  }
}

/** Resolves once every byte was handed over; rejects when the reader is gone. */
function writeAllToStdout(bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (): void => { reject(new AskpassError("output_closed")); };
    // A closed pipe is also emitted as an event, which would otherwise crash the process.
    process.stdout.once("error", fail);
    process.stdout.write(bytes, (err) => {
      if (err !== null && err !== undefined) {
        fail();
        return;
      }
      process.stdout.off("error", fail);
      resolve();
    });
  });
}

async function deliverPassword(password: Buffer): Promise<void> {
  const line = Buffer.alloc(password.length + 1, NEWLINE);
  try {
    password.copy(line);
    password.fill(0);
    await writeAllToStdout(line);
  } finally {
    password.fill(0);
    line.fill(0);
  }
}

/** Launched by sudo or the ssh tools: prints the approved password and a newline, or nothing at all. */
export async function executeAskpassHelper(options: ExecuteAskpassHelperOptions): Promise<AskpassCommandResult> {
  const env = options.env ?? process.env;
  const sessionPath = env[ASKPASS_SESSION_ENV] ?? "";
  const prompt = options.args[options.args.indexOf("--") + 1] ?? "";
  try {
    if (isatty(STDOUT_FD)) throw new AskpassError("stdout_is_terminal");
    if (sessionPath.length === 0) throw new AskpassError("session_missing");
    assertPasswordPrompt(prompt, env["SSH_ASKPASS_PROMPT"]);
    const session = await readAskpassSession(sessionPath);
    await deliverPassword(await claimAskpassPassword(session, prompt));
    await clearHelperFailure(sessionPath);
    return { ok: true, exitCode: 0 };
  } catch (err: unknown) {
    if (!(err instanceof AskpassError)) throw err;
    if (sessionPath.length > 0) await recordHelperFailure(sessionPath, err);
    return buildAskpassFailure(err, options.translator);
  }
}
