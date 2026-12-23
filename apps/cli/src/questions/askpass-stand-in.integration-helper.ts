import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { constants } from "node:os";
import { basename, dirname, join } from "node:path";
import { buffer, text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

/**
 * Stand-ins for sudo / ssh-add / ssh-keygen and the target command. Each test starts several of
 * them, so this module only loads Node built-ins: one start costs a fraction of loading the CLI.
 */
export const STAND_IN_PATH = fileURLToPath(import.meta.url);

export const TOOL_NAMES = ["sudo", "ssh-add", "ssh-keygen"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** `normal` asks like the real tool; `session_removed` drops the session first; the rest ask once in one special way. */
const STUB_MODES = [
  "normal", "session_removed", "control", "prompt_env_confirm", "prompt_env_none", "yes_no_prompt", "stdout_is_terminal",
] as const;
export type StubMode = (typeof STUB_MODES)[number];

export interface StartEvent {
  readonly event: "start";
  readonly role: string;
  readonly pid: number;
  readonly argv: string[];
  readonly env: Record<string, string>;
  readonly cwd: string;
  readonly askpass: {
    readonly path: string;
    readonly dirMode: number;
    readonly files: Array<{ readonly name: string; readonly mode: number; readonly text: string }>;
  } | null;
}
export type ProcessEvent =
  | StartEvent
  | { readonly event: "askpass"; readonly label: string; readonly code: number | null; readonly stdoutHex: string }
  | { readonly event: "signal"; readonly signal: string };

interface ToolSetup {
  readonly recordPath: string;
  readonly stubMode: StubMode;
  readonly passwordHex: string;
  readonly prompt: string;
}

interface AskpassCall {
  readonly label: string;
  readonly command: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

const PTY_RUNNER = `
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    null = os.open(os.devnull, os.O_WRONLY)
    os.dup2(null, 2)
    os.execv(sys.argv[1], sys.argv[1:])
out = b""
while True:
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
_, status = os.waitpid(pid, 0)
os.write(1, out)
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 99)
`;

function toEnvRecord(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

function recordEvent(recordPath: string, event: ProcessEvent): void {
  appendFileSync(recordPath, `${JSON.stringify(event)}\n`);
}

function describeAskpass(askpassPath: string | undefined): StartEvent["askpass"] {
  if (askpassPath === undefined || !existsSync(askpassPath)) return null;
  const dir = dirname(askpassPath);
  const files = readdirSync(dir).map((name) => {
    const filePath = join(dir, name);
    const info = statSync(filePath);
    return {
      name,
      mode: info.mode & 0o777,
      text: info.isFile() ? readFileSync(filePath, "utf8") : "",
    };
  });
  return { path: askpassPath, dirMode: statSync(dir).mode & 0o777, files };
}

export function recordStart(recordPath: string, role: string, argv: string[], askpassPath?: string): void {
  recordEvent(recordPath, {
    event: "start", role, pid: process.pid, argv, env: toEnvRecord(), cwd: process.cwd(),
    askpass: describeAskpass(askpassPath),
  });
}

async function collectAskpass(recordPath: string, call: AskpassCall): Promise<{ readonly code: number | null; readonly stdoutHex: string }> {
  const [file = "", ...args] = call.command;
  const child = spawn(file, args, { env: { ...process.env, ...call.env }, stdio: ["ignore", "pipe", "inherit"] });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const [stdout, code] = await Promise.all([buffer(child.stdout), closed]);
  const result = { code, stdoutHex: stdout.toString("hex") };
  recordEvent(recordPath, { event: "askpass", label: call.label, ...result });
  return result;
}

function specialCalls(label: Exclude<StubMode, "normal" | "session_removed">, askpassPath: string, prompt: string): AskpassCall[] {
  const viaPty = ["python3", "-c", PTY_RUNNER];
  switch (label) {
    case "control":
      return [{ label, command: [askpassPath, prompt] }];
    case "prompt_env_confirm":
      return [{ label, command: [askpassPath, prompt], env: { SSH_ASKPASS_PROMPT: "confirm" } }];
    case "prompt_env_none":
      return [{ label, command: [askpassPath, prompt], env: { SSH_ASKPASS_PROMPT: "none" } }];
    case "yes_no_prompt":
      return [{ label, command: [askpassPath, "Are you sure you want to continue connecting (yes/no/[fingerprint])? "] }];
    case "stdout_is_terminal":
      return [
        { label, command: [...viaPty, askpassPath, prompt] },
        { label: "terminal_probe", command: [...viaPty, "/bin/sh", "-c", "test -t 1 && printf yes"] },
      ];
  }
}

function removeSessionFiles(askpassPath: string): void {
  const dir = dirname(askpassPath);
  for (const name of readdirSync(dir)) {
    if (name !== basename(askpassPath)) rmSync(join(dir, name), { recursive: true });
  }
}

async function runTargetCommand(argv: readonly string[]): Promise<number> {
  const [file = "", ...args] = argv.slice(argv.indexOf("--") + 1);
  const child = spawn(file, args, { stdio: "inherit" });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => { resolve(code ?? 1); });
  });
}

async function runToolStandIn(tool: ToolName, setup: ToolSetup, argv: string[]): Promise<number> {
  const { recordPath, stubMode, passwordHex, prompt } = setup;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      recordEvent(recordPath, { event: "signal", signal });
      process.exit(128 + constants.signals[signal]);
    });
  }
  const askpassPath = process.env[tool === "sudo" ? "SUDO_ASKPASS" : "SSH_ASKPASS"];
  recordStart(recordPath, tool, argv, askpassPath);
  if (askpassPath === undefined) return 1;
  if (stubMode === "session_removed") {
    removeSessionFiles(askpassPath);
  } else if (stubMode !== "normal") {
    await Promise.all(specialCalls(stubMode, askpassPath, prompt).map((call) => collectAskpass(recordPath, call)));
    return 1;
  }
  const expectedHex = Buffer.concat([Buffer.from(passwordHex, "hex"), Buffer.from("\n")]).toString("hex");
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const answer = await collectAskpass(recordPath, { label: `attempt_${String(attempt)}`, command: [askpassPath, prompt] });
    if (answer.code !== 0 || answer.stdoutHex.length === 0) return 1;
    if (answer.stdoutHex === expectedHex) return tool === "sudo" ? runTargetCommand(argv) : 0;
  }
  return 1;
}

async function runTarget(recordPath: string, argv: string[]): Promise<number> {
  recordStart(recordPath, "target", argv);
  process.stdout.write(`target-out:${await text(process.stdin)}`);
  process.stderr.write("target-err\n");
  return 7;
}

/** Launch arguments of a tool stand-in; the arguments the tool was called with follow them. */
export function toolStandInArgs(tool: ToolName, setup: ToolSetup): string[] {
  return [STAND_IN_PATH, tool, setup.recordPath, setup.stubMode, setup.passwordHex, setup.prompt];
}

async function main([role = "", recordPath = "", ...rest]: string[]): Promise<void> {
  const tool = TOOL_NAMES.find((name) => name === role);
  if (tool === undefined) {
    process.exitCode = await runTarget(recordPath, rest);
    return;
  }
  const [modeName = "", passwordHex = "", prompt = "", ...argv] = rest;
  const stubMode = STUB_MODES.find((name) => name === modeName);
  if (stubMode === undefined) throw new Error(`unknown stub mode: ${modeName}`);
  process.exitCode = await runToolStandIn(tool, { recordPath, stubMode, passwordHex, prompt }, argv);
}

if (process.argv[1] === STAND_IN_PATH) await main(process.argv.slice(2));
