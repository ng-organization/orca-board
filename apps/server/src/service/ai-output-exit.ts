/** 给 AI 的接口出口：哪些请求要洗、用哪张清洗表（ADR 0032 第 3.7 节第 4 条）。 */
import { LOCAL_MACHINE_CODE, ProcedureCliSchema, type Identity } from "@orca-board/contract";
import { ORPCError } from "@orpc/server";
import { sanitizeAiOutput, sanitizeAiOutputError } from "../adapters/ai-output-sanitizer.ts";
import { createDefaultSanitizerContext, type SanitizerContext } from "../adapters/log-sanitizer.ts";

/** 问题接口里的命令和回答要原样传。 */
const VERBATIM_PROCEDURES: ReadonlySet<string> = new Set([
  "questions.register",
  "questions.wait",
  "questions.cancel",
]);

/** 一次请求进来时记下、出口要用的几样。 */
export interface AiExitTrace {
  /** 进到某个接口以后才有。 */
  procedure?: string;
  exposedToAi?: boolean;
  /** 凭证验过以后才有。 */
  identity?: Identity;
}

/** 记着清洗表的日志实例；每次现取，运行中登记的机器下一次请求就生效。 */
export interface AiExitLogger {
  getSanitizerContext?(): SanitizerContext;
}

/** 照接口自己声明的 `cli.exposeToAiCli`；读不出来算给 AI 用：多洗没事，漏洗不行。 */
export function isExposedToAi(meta: object): boolean {
  const cli = ProcedureCliSchema.safeParse(Reflect.get(meta, "cli"));
  return !cli.success || cli.data.exposeToAiCli;
}

export function needsAiSanitizing({ procedure, exposedToAi, identity }: AiExitTrace): boolean {
  if (procedure === undefined || exposedToAi !== true) return false;
  if (VERBATIM_PROCEDURES.has(procedure)) return false;
  // 交办人在看板上看代理名和机器名的原样。
  return !(procedure === "agents.list" && identity?.kind === "owner");
}

function readContext(logger: AiExitLogger): SanitizerContext {
  return logger.getSanitizerContext?.() ?? createDefaultSanitizerContext();
}

export function sanitizeAiExitOutput(output: unknown, logger: AiExitLogger): unknown {
  return sanitizeAiOutput(output, readContext(logger));
}

/** 直接 `instanceof` 收窄出来的类型参数是 any，从这里认。 */
function isOrpcError(error: unknown): error is ORPCError<string, unknown> {
  return error instanceof ORPCError;
}

/** 传进来的是归一化以后的报错，都是 ORPCError；别的类型发出去只剩通用的话，原样返回。 */
export function sanitizeAiExitError(error: Error, logger: AiExitLogger): Error {
  return isOrpcError(error) ? sanitizeAiOutputError(error, readContext(logger)) : error;
}

/** 调用方传终端地址的入参。 */
const ADDRESS_INPUT_FIELDS = ["from", "holder", "leadTerminalId", "baseTerminalId"] as const;

/** 固定的一句，不带设备名和代号：出口清洗会把设备名换成代号，两种认法就分不出了。 */
const AMBIGUOUS_ADDRESS_MESSAGE =
  'This address is ambiguous: the part before "/" is the name of one device and also the machine code of another device. Nothing was done. Use the terminalId from an earlier response instead, in the form <machine code>:<terminal>.';

/**
 * 回来的地址可能是照返回里的代号写的（`m2/t5`）。前半截要是一台设备的名字、又是另一台设备的代号，
 * 就不知道说的是哪台，拒掉。只查调用方传进来的入参；内部按地址配对的流程照旧认名字，不经过这里。
 */
export function refuseAmbiguousAddress(input: unknown, logger: AiExitLogger): void {
  if (typeof input !== "object" || input === null) return;
  const remotes = logger.getSanitizerContext?.().remoteMachines ?? [];
  const codes = new Set<string>([LOCAL_MACHINE_CODE, ...remotes.map((remote) => remote.machineCode)]);
  for (const field of ADDRESS_INPUT_FIELDS) {
    const value: unknown = Reflect.get(input, field);
    if (typeof value !== "string" || !value.includes("/")) continue;
    const prefix = value.slice(0, value.indexOf("/"));
    const named = remotes.find((remote) => remote.name === prefix);
    if (named === undefined || named.machineCode === prefix || !codes.has(prefix)) continue;
    throw new ORPCError("INVALID_INPUT", { status: 400, message: AMBIGUOUS_ADDRESS_MESSAGE, data: { params: { field }, retryable: false, aiHint: "fix_input" } });
  }
}
