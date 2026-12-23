import childProcess from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson } from "@orca-board/contract";
import { SUPPORTED_LOCALES } from "@orca-board/i18n";
import { z } from "zod";
import { createI18nCliTranslator } from "../shared/messages.ts";
import { recordStart, TOOL_NAMES, type ProcessEvent, type ToolName } from "./askpass-stand-in.integration-helper.ts";

/**
 * Entry point of the processes that run the code under test: the driver that calls the
 * commands and the askpass helper. Real sudo or ssh tools are never launched.
 */
export const ASKPASS_PROCESS_PATH = fileURLToPath(import.meta.url);

const ProcessConfigSchema = z.strictObject({
  sandboxDir: z.string().min(1),
  recordPath: z.string(),
  resultPath: z.string(),
  socketPath: z.string(),
  cwd: z.string(),
  locale: z.enum(SUPPORTED_LOCALES),
  uidOffset: z.number().int(),
  command: z.enum(["sudo", "askpass"]),
  runs: z.array(z.array(z.string())),
});
export type ProcessConfig = z.infer<typeof ProcessConfigSchema>;

const AskpassFileSchema = z.strictObject({ name: z.string(), mode: z.number(), text: z.string() });

export const ProcessEventSchema: z.ZodType<ProcessEvent> = z.discriminatedUnion("event", [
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
  recordStart(config.recordPath, "helper", argv);
  const outcome = await callUnderTest("askpass-helper.ts", "executeAskpassHelper", {
    args: argv.slice(argv.indexOf("--helper") + 1),
    env: process.env,
    translator: createI18nCliTranslator(config.locale),
  });
  process.exitCode = exitCodeOf(outcome);
}

async function main(role: string, configPath: string, argv: string[]): Promise<void> {
  const config = parseJson(readFileSync(configPath, "utf8"), ProcessConfigSchema);
  if (role === "helper") {
    await runHelper(config, argv);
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
