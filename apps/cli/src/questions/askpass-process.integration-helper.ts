import childProcess, { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { constants } from "node:os";
import { basename, dirname, join } from "node:path";
import { buffer, text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { parseJson } from "@orca-board/contract";
import { SUPPORTED_LOCALES } from "@orca-board/i18n";
import { z } from "zod";
import { createI18nCliTranslator } from "../shared/messages.ts";

/**
 * Entry point of every process the askpass tests launch: the driver that calls the
 * functions under test, the stand-ins for sudo / ssh-add / ssh-keygen, the askpass
 * helper and the target command. Real sudo or ssh tools are never launched.
 */
export const ASKPASS_PROCESS_PATH = fileURLToPath(import.meta.url);

const TOOL_NAMES = ["sudo", "ssh-add", "ssh-keygen"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const ProcessConfigSchema = z.strictObject({
  sandboxDir: z.string().min(1),
  recordPath: z.string(),
  resultPath: z.string(),
  socketPath: z.string(),
  cwd: z.string(),
  locale: z.enum(SUPPORTED_LOCALES),
  passwordHex: z.string(),
  prompt: z.string(),
  uidOffset: z.number().int(),
  stubMode: z.enum(["normal", "session_removed", "refusals"]),
  command: z.enum(["sudo", "askpass"]),
  runs: z.array(z.array(z.string())),
});
export type ProcessConfig = z.infer<typeof ProcessConfigSchema>;

const AskpassFileSchema = z.strictObject({ name: z.string(), mode: z.number(), text: z.string() });

export const ProcessEventSchema = z.discriminatedUnion("event", [
  z.strictObject({
    event: z.literal("start"),
    role: z.string(),
    pid: z.number(),
    argv: z.array(z.string()),
    env: z.record(z.string(), z.string()),
    cwd: z.string(),
    askpass: z
      .strictObject({ path: z.string(), dirMode: z.number(), files: z.array(AskpassFileSchema) })
      .nullable(),
  }),
  z.strictObject({
    event: z.literal("askpass"),
    label: z.string(),
    code: z.number().nullable(),
    stdoutHex: z.string(),
  }),
  z.strictObject({ event: z.literal("signal"), signal: z.string() }),
]);
export type ProcessEvent = z.infer<typeof ProcessEventSchema>;
export type StartEvent = Extract<ProcessEvent, { event: "start" }>;

const OutcomeSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), exitCode: z.number() }),
  z.object({
    ok: z.literal(false),
    failure: z.object({
      exitCode: z.number(),
      envelope: z.object({
        error: z.object({ detail: z.string().optional(), params: z.record(z.string(), z.unknown()) }),
      }),
    }),
  }),
]);
export type CommandOutcome = z.infer<typeof OutcomeSchema>;
export const DriverReportSchema = z.union([
  z.strictObject({ outcomes: z.array(OutcomeSchema) }),
  z.strictObject({ crash: z.string() }),
]);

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

function recordEvent(config: ProcessConfig, event: ProcessEvent): void {
  appendFileSync(config.recordPath, `${JSON.stringify(event)}\n`);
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

function recordStart(config: ProcessConfig, role: string, argv: string[], askpassPath?: string): void {
  recordEvent(config, {
    event: "start", role, pid: process.pid, argv, env: toEnvRecord(), cwd: process.cwd(),
    askpass: describeAskpass(askpassPath),
  });
}

function assertStandInOnly(sandboxDir: string, launchArgs: readonly unknown[]): void {
  for (const value of launchArgs.flat()) {
    if (typeof value === "object" && value !== null && "shell" in value && value.shell !== undefined && value.shell !== false) {
      throw new Error("askpass tests forbid launching through a shell");
    }
    if (typeof value !== "string" || value.startsWith(`${sandboxDir}/`)) continue;
    if (TOOL_NAMES.some((name) => basename(value) === name)) {
      throw new Error(`askpass tests forbid launching a real tool: ${value}`);
    }
  }
}

function blockRealTools(sandboxDir: string): void {
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"] as const) {
    const original = childProcess[name];
    Reflect.set(childProcess, name, new Proxy(original, {
      apply(target, thisArg, launchArgs: unknown[]): unknown {
        assertStandInOnly(sandboxDir, launchArgs);
        return Reflect.apply(target, thisArg, launchArgs);
      },
    }));
  }
  for (const name of ["exec", "execSync"] as const) {
    Reflect.set(childProcess, name, () => {
      throw new Error("askpass tests forbid launching through a shell");
    });
  }
  syncBuiltinESMExports();
}

function standInPath(sandboxDir: string, tool: ToolName): string {
  const toolPath = join(sandboxDir, "bin", tool);
  if (!existsSync(toolPath)) throw new Error(`missing stand-in for ${tool}: ${toolPath}`);
  return toolPath;
}

async function callUnderTest(fileName: string, exportName: string, options: object): Promise<CommandOutcome> {
  const loaded: unknown = await import(new URL(`./${fileName}`, import.meta.url).href);
  const fn: unknown = typeof loaded === "object" && loaded !== null ? Reflect.get(loaded, exportName) : undefined;
  if (typeof fn !== "function") throw new Error(`${fileName} does not export ${exportName}`);
  const returned: unknown = await Reflect.apply(fn, undefined, [options]);
  return OutcomeSchema.parse(returned);
}

function exitCodeOf(outcome: CommandOutcome): number {
  return outcome.ok ? outcome.exitCode : outcome.failure.exitCode;
}

function pretendOtherUser(uidOffset: number): void {
  const realUid = process.getuid?.() ?? 0;
  const fakeUid = (): number => realUid + uidOffset;
  Reflect.set(process, "getuid", fakeUid);
  Reflect.set(process, "geteuid", fakeUid);
}

async function runDriver(config: ProcessConfig, configPath: string): Promise<void> {
  const options = {
    sudoPath: standInPath(config.sandboxDir, "sudo"),
    sshAddPath: standInPath(config.sandboxDir, "ssh-add"),
    sshKeygenPath: standInPath(config.sandboxDir, "ssh-keygen"),
    socketPath: config.socketPath,
    env: process.env,
    cwd: config.cwd,
    helperCommand: [process.execPath, ASKPASS_PROCESS_PATH, "helper", configPath, "askpass", "--helper"],
    translator: createI18nCliTranslator(config.locale),
  };
  blockRealTools(config.sandboxDir);
  if (config.uidOffset !== 0) pretendOtherUser(config.uidOffset);
  const outcomes: CommandOutcome[] = [];
  for (const args of config.runs) {
    const outcome = config.command === "sudo"
      ? await callUnderTest("sudo-command.ts", "executeSudoCommand", { ...options, args })
      : await callUnderTest("askpass-command.ts", "executeAskpassCommand", { ...options, args });
    outcomes.push(outcome);
    process.exitCode = exitCodeOf(outcome);
  }
  writeFileSync(config.resultPath, JSON.stringify({ outcomes }));
}

async function runHelper(config: ProcessConfig, argv: string[]): Promise<void> {
  recordStart(config, "helper", argv);
  const outcome = await callUnderTest("askpass-helper.ts", "executeAskpassHelper", {
    args: argv.slice(argv.indexOf("--helper") + 1),
    env: process.env,
    translator: createI18nCliTranslator(config.locale),
  });
  process.exitCode = exitCodeOf(outcome);
}

async function collectAskpass(
  config: ProcessConfig, label: string, command: readonly string[], extraEnv: Readonly<Record<string, string>> = {},
): Promise<{ readonly code: number | null; readonly stdoutHex: string }> {
  const [file = "", ...args] = command;
  const child = spawn(file, args, { env: { ...process.env, ...extraEnv }, stdio: ["ignore", "pipe", "inherit"] });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const [stdout, code] = await Promise.all([buffer(child.stdout), closed]);
  const result = { code, stdoutHex: stdout.toString("hex") };
  recordEvent(config, { event: "askpass", label, ...result });
  return result;
}

async function runRefusals(config: ProcessConfig, askpassPath: string): Promise<void> {
  const viaPty = ["python3", "-c", PTY_RUNNER];
  await Promise.all([
    collectAskpass(config, "control", [askpassPath, config.prompt]),
    collectAskpass(config, "prompt_env_confirm", [askpassPath, config.prompt], { SSH_ASKPASS_PROMPT: "confirm" }),
    collectAskpass(config, "prompt_env_none", [askpassPath, config.prompt], { SSH_ASKPASS_PROMPT: "none" }),
    collectAskpass(config, "yes_no_prompt", [
      askpassPath, "Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
    ]),
    collectAskpass(config, "stdout_is_terminal", [...viaPty, askpassPath, config.prompt]),
    collectAskpass(config, "terminal_probe", [...viaPty, "/bin/sh", "-c", "test -t 1 && printf yes"]),
  ]);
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

async function runToolStandIn(config: ProcessConfig, tool: ToolName, argv: string[]): Promise<number> {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      recordEvent(config, { event: "signal", signal });
      process.exit(128 + constants.signals[signal]);
    });
  }
  const askpassPath = process.env[tool === "sudo" ? "SUDO_ASKPASS" : "SSH_ASKPASS"];
  recordStart(config, tool, argv, askpassPath);
  if (askpassPath === undefined) return 1;
  if (config.stubMode === "refusals") {
    await runRefusals(config, askpassPath);
    return 1;
  }
  if (config.stubMode === "session_removed") removeSessionFiles(askpassPath);
  const expectedHex = Buffer.concat([Buffer.from(config.passwordHex, "hex"), Buffer.from("\n")]).toString("hex");
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const answer = await collectAskpass(config, `attempt_${String(attempt)}`, [askpassPath, config.prompt]);
    if (answer.code !== 0 || answer.stdoutHex.length === 0) return 1;
    if (answer.stdoutHex === expectedHex) return tool === "sudo" ? runTargetCommand(argv) : 0;
  }
  return 1;
}

async function runTarget(config: ProcessConfig, argv: string[]): Promise<number> {
  recordStart(config, "target", argv);
  process.stdout.write(`target-out:${await text(process.stdin)}`);
  process.stderr.write("target-err\n");
  return 7;
}

async function main(role: string, configPath: string, argv: string[]): Promise<void> {
  const config = parseJson(readFileSync(configPath, "utf8"), ProcessConfigSchema);
  const tool = TOOL_NAMES.find((name) => name === role);
  if (tool !== undefined) {
    process.exitCode = await runToolStandIn(config, tool, argv);
  } else if (role === "helper") {
    await runHelper(config, argv);
  } else if (role === "target") {
    process.exitCode = await runTarget(config, argv);
  } else {
    await runDriver(config, configPath).catch((err: unknown) => {
      writeFileSync(config.resultPath, JSON.stringify({ crash: err instanceof Error ? err.message : String(err) }));
      process.exitCode = 1;
    });
  }
}

if (process.argv[1] === ASKPASS_PROCESS_PATH) {
  await main(process.argv[2] ?? "", process.argv[3] ?? "", process.argv.slice(4));
}
