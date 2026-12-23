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
  /** 调用方原样传来的入参，换回设备名之前的。 */
  callerInput?: unknown;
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
/** 别的写法（设备编号、另一个代号）有的起人分支会再按设备名认一遍，认不准，不叫调用方去试。 */
const AMBIGUOUS_MACHINE_MESSAGE =
  "This machine value is ambiguous: it is the name of one device and also the machine code of another device. Nothing was done. Ask the owner which device is meant; it can only be targeted after the owner renames the device so the two no longer collide.";
/** 编号只有这一种写法，没有别的可换。 */
const AMBIGUOUS_ENTRY_MESSAGE =
  'This entry id is ambiguous: the part before "/" is the name of one device and also the machine code of another device. Nothing was done. An AI cannot refer to this entry; only the owner can answer it on the board.';

/** 收件箱编号是「地址#序号」，库里记的地址用设备名，查找时整串比对，进来时就得换回去。 */
const ENTRY_ID_INPUT_PATHS = ["entryId", "report.replaces"] as const;

function readRemotes(logger: AiExitLogger) {
  return logger.getSanitizerContext?.().remoteMachines ?? [];
}

function readPath(input: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => {
    if (typeof value !== "object" || value === null) return undefined;
    const next: unknown = Reflect.get(value, key);
    return next;
  }, input);
}

/** 只改指到的那一项（点表示嵌一层），返回新的一份；没有的项不添。 */
function mapInput(input: unknown, path: string, map: (value: unknown) => unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const [head = "", ...rest] = path.split(".");
  if (!(head in input)) return input;
  const value: unknown = Reflect.get(input, head);
  return { ...input, [head]: rest.length === 0 ? map(value) : mapInput(value, rest.join("."), map) };
}

/** 认法跟终端地址一样：设备名优先，查不到才按代号认；本机的地址不带前缀。 */
function withDeviceName(value: unknown, logger: AiExitLogger): unknown {
  if (typeof value !== "string" || !value.includes("/")) return value;
  const slash = value.indexOf("/");
  const prefix = value.slice(0, slash);
  const remotes = readRemotes(logger);
  if (remotes.some((remote) => remote.name === prefix)) return value;
  if (prefix === LOCAL_MACHINE_CODE) return value.slice(slash + 1);
  const coded = remotes.find((remote) => remote.machineCode === prefix);
  return coded === undefined ? value : `${coded.name}${value.slice(slash)}`;
}

/** 把收件箱编号里代号写法的地址换回设备名；返回新的一份。看板传的本来就是设备名，原样过。 */
export function restoreEntryIdInputs(input: unknown, logger: AiExitLogger): unknown {
  return ENTRY_ID_INPUT_PATHS.reduce<unknown>(
    (restored, path) => mapInput(restored, path, (value) => withDeviceName(value, logger)),
    input,
  );
}

/** 装本机路径的入参。开组和调度的终端只起在主控机上，不写设备就是它；起人不写设备是自动挑。 */
const HOME_PATH_INPUTS = [
  { path: "cwd", omittedMeansMaster: true },
  { path: "worktree.repoPath", omittedMeansMaster: false },
  { path: "worktree.worktreePath", omittedMeansMaster: false },
  { path: "pretests.repoPath", omittedMeansMaster: false },
] as const;

/** 返回里的家目录洗成了 `~`，原样传回来时要认。 */
function isHomePath(value: unknown): value is string {
  return typeof value === "string" && (value === "~" || value.startsWith("~/"));
}

/** 只拿得到主控机的家目录；别的设备、还没定的设备都给不出。 */
function targetHome(input: unknown, omittedMeansMaster: boolean, logger: AiExitLogger): string | undefined {
  const machine = readPath(input, "machine");
  const onMaster = machine === LOCAL_MACHINE_CODE || (machine === undefined && omittedMeansMaster);
  return onMaster ? logger.getSanitizerContext?.().homeDir.replace(/\/+$/u, "") : undefined;
}

/** `~` 交给 git 是个普通的目录名，进来时就按目标设备的家目录展开。 */
export function expandHomePathInputs(input: unknown, logger: AiExitLogger): unknown {
  return HOME_PATH_INPUTS.reduce<unknown>((expanded, { path, omittedMeansMaster }) => {
    const home = targetHome(input, omittedMeansMaster, logger);
    if (home === undefined) return expanded;
    return mapInput(expanded, path, (value) => (isHomePath(value) ? `${home}${value.slice(1)}` : value));
  }, input);
}

/** 固定的一句，不带路径和设备名，出口清洗换不掉。 */
const HOME_PATH_MESSAGE =
  'A path starting with "~" can only be used when the target is the master machine (machine "m1"). Nothing was done. Pass an absolute path instead.';

export function refuseUnexpandableHomePath(input: unknown, logger: AiExitLogger): void {
  for (const { path, omittedMeansMaster } of HOME_PATH_INPUTS) {
    if (!isHomePath(readPath(input, path)) || targetHome(input, omittedMeansMaster, logger) !== undefined) continue;
    throw new ORPCError("INVALID_INPUT", { status: 400, message: HOME_PATH_MESSAGE, data: { params: { field: path }, retryable: false, aiHint: "fix_input" } });
  }
}

/** 写着设备的那一段：`machine` 整个值就是，地址和编号是 `/` 前半截。 */
function deviceRefOf(field: string, value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (field === "machine") return value;
  return value.includes("/") ? value.slice(0, value.indexOf("/")) : undefined;
}

function ambiguousMessage(field: string): string {
  if (field === "machine") return AMBIGUOUS_MACHINE_MESSAGE;
  return ENTRY_ID_INPUT_PATHS.some((path) => path === field) ? AMBIGUOUS_ENTRY_MESSAGE : AMBIGUOUS_ADDRESS_MESSAGE;
}

/**
 * 回来的地址或 `machine` 可能是照返回里的代号写的（`m2/t5`、`m2`）。它要是一台设备的名字、又是另一台设备的代号，
 * 就不知道说的是哪台，拒掉。只查调用方传进来的入参；内部按地址配对的流程照旧认名字，不经过这里。
 */
export function refuseAmbiguousAddress(input: unknown, logger: AiExitLogger): void {
  if (typeof input !== "object" || input === null) return;
  const remotes = readRemotes(logger);
  const codes = new Set<string>([LOCAL_MACHINE_CODE, ...remotes.map((remote) => remote.machineCode)]);
  for (const field of ["machine", ...ADDRESS_INPUT_FIELDS, ...ENTRY_ID_INPUT_PATHS]) {
    const ref = deviceRefOf(field, readPath(input, field));
    const named = remotes.find((remote) => remote.name === ref);
    if (ref === undefined || named === undefined || named.machineCode === ref || !codes.has(ref)) continue;
    throw new ORPCError("INVALID_INPUT", { status: 400, message: ambiguousMessage(field), data: { params: { field }, retryable: false, aiHint: "fix_input" } });
  }
}
