import { spawn, type ChildProcess } from "node:child_process";
import { constants, homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { resolveAskpassSocketPath, type AskpassCommand } from "@orca-board/host-runtime";
import { extractFsErrorCode } from "../shared/fs-defaults.ts";
import type { CliTranslator } from "../shared/messages.ts";
import { resolveCliPaths } from "../shared/paths.ts";
import { parseReasonedCommand, type ReasonedCommand } from "./askpass-args.ts";
import { registerAskpassCommand } from "./askpass-connection.ts";
import { AskpassError, buildAskpassFailure, type AskpassCommandResult } from "./askpass-failure.ts";
import { withAskpassSessionDir } from "./askpass-session.ts";

const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const SIGNAL_EXIT_BASE = 128;
const CLI_BIN_PATH = fileURLToPath(new URL("../bin.ts", import.meta.url));
const DEFAULT_HELPER_COMMAND: readonly string[] = [process.execPath, CLI_BIN_PATH, "askpass", "--helper"];

export interface AskpassRunOptions {
  /** Raw arguments after the command name. */
  readonly args: readonly string[];
  readonly socketPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  /** Full launch command of the helper, including `askpass --helper`. */
  readonly helperCommand?: readonly string[];
  readonly translator?: CliTranslator;
}

export interface AskpassLaunch {
  readonly program: AskpassCommand["program"];
  readonly file: string;
  readonly args: readonly string[];
  readonly env: (scriptPath: string) => Readonly<Record<string, string | undefined>>;
}

/** Forwards termination signals to the child; `aborted` fires first so the backend request is dropped. */
class SignalRelay {
  readonly #controller = new AbortController();
  #child: ChildProcess | null = null;
  #received: NodeJS.Signals | null = null;
  readonly #relay = (signal: NodeJS.Signals): void => {
    this.#received ??= signal;
    this.#controller.abort();
    this.#child?.kill(signal);
  };

  constructor() {
    for (const signal of FORWARDED_SIGNALS) process.on(signal, this.#relay);
  }

  get aborted(): AbortSignal {
    return this.#controller.signal;
  }

  get exitCode(): number | null {
    return this.#received === null ? null : signalExitCode(this.#received);
  }

  attach(child: ChildProcess): void {
    this.#child = child;
  }

  dispose(): void {
    for (const signal of FORWARDED_SIGNALS) process.off(signal, this.#relay);
  }
}

function signalExitCode(signal: NodeJS.Signals): number {
  return SIGNAL_EXIT_BASE + constants.signals[signal];
}

function waitForExit(child: ChildProcess, program: string): Promise<number> {
  return new Promise((resolve, reject) => {
    child.on("error", (err: Error) => {
      // Also emitted when a signal cannot be delivered (sudo runs as root); the child is still running then.
      if (child.pid === undefined) {
        reject(new AskpassError("launch_failed", { program, code: extractFsErrorCode(err) }));
      }
    });
    child.once("exit", (code, signal) => {
      resolve(signal === null ? (code ?? 1) : signalExitCode(signal));
    });
  });
}

async function runRegistered(
  options: AskpassRunOptions,
  command: ReasonedCommand,
  launch: AskpassLaunch,
  relay: SignalRelay,
): Promise<number> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const socketPath = options.socketPath ?? resolveAskpassSocketPath(resolveCliPaths(env, homedir()).stateDir);
  const terminalId = env["HC_TERMINAL_ID"]?.trim() ?? "";
  const registration = await registerAskpassCommand(socketPath, {
    program: launch.program,
    argv: command.argv,
    cwd,
    reason: command.reason,
    terminalId: terminalId.length > 0 ? terminalId : null,
  }, relay.aborted);
  try {
    return await withAskpassSessionDir(
      { socketPath, sessionToken: registration.sessionToken },
      options.helperCommand ?? DEFAULT_HELPER_COMMAND,
      async (dir) => {
        relay.aborted.throwIfAborted();
        const child = spawn(launch.file, launch.args, { cwd, env: launch.env(dir.scriptPath), stdio: "inherit" });
        relay.attach(child);
        const exitCode = await waitForExit(child, launch.program);
        const helperFailure = exitCode === 0 ? null : await dir.readHelperFailure();
        if (helperFailure !== null) throw helperFailure;
        return exitCode;
      },
    );
  } finally {
    registration.close();
  }
}

/** Shared flow of `orca sudo` and `orca askpass`: register, run the tool, explain why it was not approved. */
export async function runWithAskpass(
  options: AskpassRunOptions,
  buildLaunch: (command: ReasonedCommand, env: Readonly<Record<string, string | undefined>>) => AskpassLaunch,
): Promise<AskpassCommandResult> {
  const relay = new SignalRelay();
  try {
    const command = parseReasonedCommand(options.args);
    const exitCode = await runRegistered(options, command, buildLaunch(command, options.env ?? process.env), relay);
    return { ok: true, exitCode: relay.exitCode ?? exitCode };
  } catch (err: unknown) {
    // Once interrupted, every later failure is a consequence of the signal.
    if (relay.exitCode !== null) return { ok: true, exitCode: relay.exitCode };
    if (err instanceof AskpassError) return buildAskpassFailure(err, options.translator);
    throw err;
  } finally {
    relay.dispose();
  }
}
