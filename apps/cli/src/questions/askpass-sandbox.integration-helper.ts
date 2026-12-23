import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { parseJson } from "@orca-board/contract";
import { shellSingleQuote } from "@orca-board/host-runtime";
import type { AskpassCommandResult } from "./askpass-failure.ts";
import {
  ASKPASS_PROCESS_PATH, DriverReportSchema, ProcessEventSchema,
  type CommandOutcome, type ProcessConfig,
} from "./askpass-process.integration-helper.ts";
import {
  STAND_IN_PATH, TOOL_NAMES, toolStandInArgs, type ProcessEvent, type StartEvent, type StubMode, type ToolName,
} from "./askpass-stand-in.integration-helper.ts";
import {
  startFakeAskpassBackend, type ClaimDecision, type FakeAskpassBackend,
} from "./fake-askpass-backend.integration-helper.ts";
import { executeSudoCommand } from "./sudo-command.ts";

export interface AskpassSandboxOptions {
  readonly decide: (claimNumber: number) => ClaimDecision;
  /** Password the stand-in tools accept. */
  readonly password: string;
  readonly prompt?: string;
  readonly workDirName?: string;
  readonly locale?: ProcessConfig["locale"];
  readonly stubMode?: StubMode;
  readonly uidOffset?: number;
  readonly env?: Readonly<Record<string, string>>;
}

interface CommandRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly outcomes: readonly CommandOutcome[];
}

interface RunningCommand {
  readonly kill: (signal: NodeJS.Signals) => void;
  readonly done: Promise<CommandRun>;
}

export interface AskpassSandbox {
  readonly backend: FakeAskpassBackend;
  readonly socketPath: string;
  readonly workDir: string;
  /** Runs several argument lists one after another in a single driver process. */
  readonly start: (command: ProcessConfig["command"], runs: readonly string[][], stdin?: string) => Promise<RunningCommand>;
  readonly run: (command: ProcessConfig["command"], args: string[], stdin?: string) => Promise<CommandRun>;
  /** Calls `orca sudo` in this process: saves one CLI start in tests that launch the helper several times. */
  readonly runSudoHere: (args: string[]) => Promise<AskpassCommandResult>;
  readonly targetCommand: (...args: string[]) => string[];
  readonly events: () => ProcessEvent[];
  readonly starts: (role: ToolName | "helper" | "target") => StartEvent[];
}

const PASSED_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "ORCA_ISOLATED_RUN"] as const;
const cleanups: Array<() => Promise<void>> = [];

export async function disposeAskpassSandboxes(): Promise<void> {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
}

function pickEnv(extra: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of PASSED_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

async function writeStandIns(rootDir: string, recordPath: string, options: AskpassSandboxOptions): Promise<void> {
  await mkdir(join(rootDir, "bin"));
  await Promise.all(TOOL_NAMES.map(async (tool) => {
    const toolPath = join(rootDir, "bin", tool);
    const launch = [process.execPath, ...toolStandInArgs(tool, {
      recordPath,
      stubMode: options.stubMode ?? "normal",
      passwordHex: Buffer.from(options.password, "utf8").toString("hex"),
      prompt: options.prompt ?? "[sudo] password: ",
    })];
    await writeFile(toolPath, `#!/bin/sh\nexec ${launch.map((part) => shellSingleQuote(part)).join(" ")} "$@"\n`);
    await chmod(toolPath, 0o755);
  }));
}

function readEvents(recordPath: string): ProcessEvent[] {
  if (!existsSync(recordPath)) return [];
  return readFileSync(recordPath, "utf8").split("\n").filter((line) => line.length > 0)
    .map((line) => parseJson(line, ProcessEventSchema));
}

function assertCleanWire(backend: FakeAskpassBackend): void {
  if (backend.protocolErrors.length > 0) throw new Error(`bad wire message: ${backend.protocolErrors.join("; ")}`);
}

function launchDriver(
  configPath: string, resultPath: string, env: Record<string, string>, stdin: string, backend: FakeAskpassBackend,
): RunningCommand {
  const child = spawn(process.execPath, [ASKPASS_PROCESS_PATH, "driver", configPath], { env });
  child.stdin.on("error", (err: NodeJS.ErrnoException) => {
    // The driver may exit without reading its input.
    if (err.code !== "EPIPE") throw err;
  });
  child.stdin.end(stdin);
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  cleanups.push(async () => {
    child.kill("SIGKILL");
    await closed;
  });
  const done = Promise.all([text(child.stdout), text(child.stderr), closed]).then(([stdout, stderr, code]) => {
    if (!existsSync(resultPath)) throw new Error(`driver left no result (exit ${String(code)}): ${stderr}`);
    const report = parseJson(readFileSync(resultPath, "utf8"), DriverReportSchema);
    if ("crash" in report) throw new Error(report.crash);
    assertCleanWire(backend);
    return { code, stdout, stderr, outcomes: report.outcomes };
  });
  return { kill: (signal) => { child.kill(signal); }, done };
}

export async function createAskpassSandbox(options: AskpassSandboxOptions): Promise<AskpassSandbox> {
  const rootDir = await realpath(await mkdtemp(join(tmpdir(), "orca-askpass-")));
  // Unix socket paths are limited to about 100 bytes, so the socket gets its own short directory.
  const socketRoot = await realpath(await mkdtemp(join(process.env["ORCA_SHORT_SOCKET_DIR"] ?? "/tmp", "oa-")));
  const socketPath = join(socketRoot, "askpass", "askpass.sock");
  const backend = await startFakeAskpassBackend({ socketPath, decide: options.decide });
  cleanups.push(async () => {
    await backend.close();
    await Promise.all([rootDir, socketRoot].map((dir) => rm(dir, { recursive: true, force: true })));
  });
  const workDir = join(rootDir, options.workDirName ?? "work");
  const configPath = join(rootDir, "config.json");
  const recordPath = join(rootDir, "events.jsonl");
  await mkdir(workDir);
  await writeStandIns(rootDir, recordPath, options);
  let runCount = 0;

  const writeConfig = async (command: ProcessConfig["command"], runs: readonly string[][]): Promise<string> => {
    runCount += 1;
    const resultPath = join(rootDir, `result-${String(runCount)}.json`);
    const config: ProcessConfig = {
      sandboxDir: rootDir, recordPath, resultPath, socketPath, cwd: workDir, command, runs: [...runs],
      locale: options.locale ?? "zh-CN",
      uidOffset: options.uidOffset ?? 0,
    };
    await writeFile(configPath, JSON.stringify(config));
    return resultPath;
  };
  const start: AskpassSandbox["start"] = async (command, runs, stdin = "") => {
    const resultPath = await writeConfig(command, runs);
    return launchDriver(configPath, resultPath, pickEnv(options.env ?? {}), stdin, backend);
  };
  const events = (): ProcessEvent[] => readEvents(recordPath);
  return {
    backend, socketPath, workDir, start, events,
    run: async (command, args, stdin) => (await start(command, [args], stdin)).done,
    runSudoHere: async (args) => {
      await writeConfig("sudo", [args]);
      const outcome = await executeSudoCommand({
        args, socketPath, cwd: workDir, env: pickEnv(options.env ?? {}), sudoPath: join(rootDir, "bin", "sudo"),
        helperCommand: [process.execPath, ASKPASS_PROCESS_PATH, "helper", configPath, "askpass", "--helper"],
      });
      assertCleanWire(backend);
      return outcome;
    },
    targetCommand: (...args) => [process.execPath, STAND_IN_PATH, "target", recordPath, ...args],
    starts: (role) =>
      events().filter((event): event is StartEvent => event.event === "start" && event.role === role),
  };
}
