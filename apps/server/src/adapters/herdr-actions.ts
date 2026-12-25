import { basename } from "node:path";
import type { z } from "zod";
import { HerdrRpcError, type HerdrConnection } from "./herdr-connection.ts";
import {
  HerdrInterruptResultSchema,
  HerdrPutResultSchema,
  HerdrReadResultSchema,
  HerdrTerminalSchema,
  type HerdrExecResult,
  type HerdrInterruptParams,
  type HerdrInterruptResult,
  type HerdrPutParams,
  type HerdrPutResult,
  type HerdrReadParams,
  type HerdrReadResult,
  type HerdrSetTerminalLabelsParams,
  type HerdrTerminal,
  type RemoteExecParams,
} from "./herdr-types.ts";
import { z as zod } from "zod";

const RPC_CALL_TIMEOUT_MS = 10_000;
const PUT_CALL_TIMEOUT_MS = 30_000;
const INTERRUPT_CALL_TIMEOUT_MS = 20_000;

const HerdrRpcErrorDataSchema = zod.object({
  kind: zod.string().min(1),
});

// Wire shape of herdr-core `machine.exec`: stdout and stderr travel as base64 strings.
// Kept private inside HerdrClient's action helper so callers only ever receive decoded Buffers.
const HerdrExecWireResultSchema = zod.object({
  code: zod.number().int().nullable().optional(),
  signal: zod.number().int().nullable().optional(),
  stdout: zod.string(),
  stderr: zod.string(),
  truncated: zod.boolean(),
  timed_out: zod.boolean(),
  ms: zod.number().int().nonnegative(),
});

const FORBIDDEN_REMOTE_EXEC_BINS = new Set<string>([
  "claude",
  "agy",
  "antigravity",
  "antigravity-cli",
  "codex",
  "hc",
  "herdr",
  "herdr-core",
]);

/**
 * Exact arguments permitted for the #449 slash-commands `initialize` probe.
 * Other `claude` invocations and all other entries in `FORBIDDEN_REMOTE_EXEC_BINS`
 * remain denied here until #452 decides the fate of the list as a whole.
 */
export const CLAUDE_SLASH_COMMANDS_PROBE_ARGS = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--no-session-persistence",
] as const;

const AGY_PROBE_ARGS: readonly (readonly string[])[] = [
  ["models"],
  ["models", "--plain"],
  ["--version"],
];

const READONLY_PROBE_ALLOWLIST = new Map<string, readonly (readonly string[])[]>([
  ["hc", [["--version"], ["-V"]]],
  ["agy", AGY_PROBE_ARGS],
  ["antigravity", AGY_PROBE_ARGS],
  ["antigravity-cli", AGY_PROBE_ARGS],
  ["claude", [["--version"], CLAUDE_SLASH_COMMANDS_PROBE_ARGS]],
  ["codex", [["--version"]]],
]);

function isAllowedReadonlyProbe(rawCmd: string, rest: readonly string[]): boolean {
  const allowed = READONLY_PROBE_ALLOWLIST.get(rawCmd);
  if (allowed === undefined) return false;
  return allowed.some(
    (probe) => probe.length === rest.length && probe.every((arg, i) => rest[i] === arg),
  );
}

const ACCOUNT_POOL_BINS = new Set<string>(["cswap", "agy-swap"]);

const ALLOWED_ACCOUNT_POOL_SUBCOMMANDS = new Set<string>([
  "list",
  "status",
  "quota",
  "usage",
  "version",
  "help",
]);

const ACCOUNT_POOL_INFO_FLAGS = new Set<string>(["-h", "--help", "-v", "-V", "--version"]);

const SIMPLE_WRAPPERS = new Set<string>(["nohup", "command", "exec"]);
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  nice: new Set(["-n", "--adjustment"]),
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
  sudo: new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-U", "--other-user"]),
};

export class RemoteExecCommandDeniedError extends Error {
  readonly command: string;

  constructor(command: string, reason: string) {
    super(`Remote exec command "${command}" denied: ${reason}`);
    this.name = "RemoteExecCommandDeniedError";
    this.command = command;
  }
}

function normalizeBinName(raw: string): string {
  return basename(raw.trim()).toLowerCase();
}

function isEnvAssignment(wrapper: string, token: string): boolean {
  return wrapper === "env" && !token.startsWith("-") && token.includes("=");
}

function stepWrapperToken(
  token: string,
  wrapper: string,
  valueFlags: ReadonlySet<string> | undefined,
): number | "done" | "after_next" {
  if (token === "--") return "after_next";
  if (isEnvAssignment(wrapper, token)) return 1;
  if (token.startsWith("-")) return valueFlags?.has(token) === true ? 2 : 1;
  return wrapper === "timeout" ? "after_next" : "done";
}

function advanceWrapperIndex(argv: readonly string[], startIdx: number, wrapper: string): number {
  let idx = startIdx + 1;
  const valueFlags = WRAPPER_VALUE_FLAGS[wrapper];
  while (idx < argv.length) {
    const token = argv[idx];
    if (token === undefined) break;
    const step = stepWrapperToken(token, wrapper, valueFlags);
    if (step === "done") return idx;
    if (step === "after_next") return idx + 1;
    idx += step;
  }
  return idx;
}

function resolveEffectiveArgvIndex(argv: readonly string[]): number {
  let idx = 0;
  while (idx < argv.length) {
    const raw = argv[idx];
    if (raw === undefined) break;
    const bin = normalizeBinName(raw);
    if (SIMPLE_WRAPPERS.has(bin) || bin in WRAPPER_VALUE_FLAGS) {
      const nextIdx = advanceWrapperIndex(argv, idx, bin);
      if (nextIdx <= idx) break;
      idx = nextIdx;
      continue;
    }
    return idx;
  }
  return idx;
}

function assertAccountPoolSubcommandAllowed(bin: string, rest: readonly string[]): void {
  let firstPositional: string | null = null;
  let sawInfoFlag = false;
  for (const token of rest) {
    if (token === "--") {
      throw new RemoteExecCommandDeniedError(bin, "process-spawning separator is forbidden");
    }
    if (token.startsWith("-")) {
      if (ACCOUNT_POOL_INFO_FLAGS.has(token)) sawInfoFlag = true;
      continue;
    }
    firstPositional = token.toLowerCase();
    break;
  }
  if (firstPositional === null) {
    if (sawInfoFlag) return;
    throw new RemoteExecCommandDeniedError(bin, "missing read-only quota subcommand");
  }
  if (!ALLOWED_ACCOUNT_POOL_SUBCOMMANDS.has(firstPositional)) {
    throw new RemoteExecCommandDeniedError(
      `${bin} ${firstPositional}`,
      "only read-only quota subcommands are allowed on remote exec",
    );
  }
}

export function assertRemoteExecCommandAllowed(argv: readonly string[]): void {
  if (argv.length === 0) {
    throw new RemoteExecCommandDeniedError("", "empty argv");
  }
  const cmdIdx = resolveEffectiveArgvIndex(argv);
  const rawCmd = argv[cmdIdx];
  if (rawCmd === undefined || rawCmd.trim().length === 0) {
    throw new RemoteExecCommandDeniedError("", "missing executable after wrapper");
  }
  const bin = normalizeBinName(rawCmd);
  if (FORBIDDEN_REMOTE_EXEC_BINS.has(bin)) {
    if (cmdIdx === 0 && isAllowedReadonlyProbe(rawCmd, argv.slice(1))) {
      return;
    }
    throw new RemoteExecCommandDeniedError(bin, "AI/herdr binaries are forbidden on remote exec");
  }
  if (ACCOUNT_POOL_BINS.has(bin)) {
    assertAccountPoolSubcommandAllowed(bin, argv.slice(cmdIdx + 1));
  }
}

export function extractHerdrRpcErrorKind(err: unknown): string | null {
  if (!(err instanceof HerdrRpcError)) {
    return null;
  }
  const parsed = HerdrRpcErrorDataSchema.safeParse(err.data);
  return parsed.success ? parsed.data.kind : null;
}

export async function callOnDedicatedConnection<T>(
  openDedicated: (label: string) => HerdrConnection,
  label: string,
  method: string,
  params: Record<string, unknown>,
  schema: z.ZodType<T>,
  timeoutMs: number,
): Promise<T> {
  const conn = openDedicated(label);
  try {
    return await conn.call(method, params, schema, timeoutMs);
  } finally {
    await conn.close();
  }
}

export async function callExecOnMachine(
  conn: HerdrConnection,
  params: RemoteExecParams,
): Promise<HerdrExecResult> {
  const wire = await conn.call(
    "machine.exec",
    {
      ...(params.onLocalCore === true ? {} : { on: params.machineName }),
      argv: [...params.argv],
      timeout: params.timeoutSeconds,
      ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
      ...(params.inputBase64 !== undefined ? { input: params.inputBase64 } : {}),
    },
    HerdrExecWireResultSchema,
    (params.timeoutSeconds + 3) * 1000,
  );
  return {
    ...wire,
    stdout: Buffer.from(wire.stdout, "base64"),
    stderr: Buffer.from(wire.stderr, "base64"),
  };
}

export function callReadTerminalScreen(
  rpcConn: HerdrConnection,
  params: HerdrReadParams,
): Promise<HerdrReadResult> {
  return rpcConn.call(
    "terminal.read",
    {
      terminal: params.terminal,
      ...(params.lines !== undefined ? { lines: params.lines } : {}),
    },
    HerdrReadResultSchema,
    params.timeoutMs ?? RPC_CALL_TIMEOUT_MS,
  );
}

export function callPutTerminalFile(
  openDedicated: (label: string) => HerdrConnection,
  params: HerdrPutParams,
): Promise<HerdrPutResult> {
  return callOnDedicatedConnection(
    openDedicated,
    "put",
    "terminal.put",
    { terminal: params.terminal, name: params.name, data: params.dataBase64 },
    HerdrPutResultSchema,
    PUT_CALL_TIMEOUT_MS,
  );
}

export function callInterruptTerminal(
  openDedicated: (label: string) => HerdrConnection,
  params: HerdrInterruptParams,
): Promise<HerdrInterruptResult> {
  const timeoutMs =
    params.timeoutSeconds !== undefined
      ? (params.timeoutSeconds + 5) * 1000
      : INTERRUPT_CALL_TIMEOUT_MS;
  return callOnDedicatedConnection(
    openDedicated,
    "interrupt",
    "terminal.interrupt",
    {
      terminal: params.terminal,
      ...(params.timeoutSeconds !== undefined ? { timeout: params.timeoutSeconds } : {}),
    },
    HerdrInterruptResultSchema,
    timeoutMs,
  );
}

export function callSetTerminalLabels(
  rpcConn: HerdrConnection,
  params: HerdrSetTerminalLabelsParams,
): Promise<HerdrTerminal> {
  return rpcConn.call(
    "terminal.label",
    {
      terminal: params.terminal,
      labels: { ...params.labels },
    },
    HerdrTerminalSchema,
    RPC_CALL_TIMEOUT_MS,
  );
}
