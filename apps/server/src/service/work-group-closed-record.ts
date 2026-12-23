import { posix } from "node:path";
import {
  AiProgramIdSchema, ConversationSessionIdSchema, FixedModelIdSchema, ReasoningEffortSchema, parseModelMetadata,
  type ReasoningEffort, type WorkGroupMemberRecord,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";

/** 关掉的人留的底；角色和终端编号在他自己的登记里。 */
export interface ClosedMemberRecord {
  readonly closedAt: string;
  readonly issueNumber: number;
  readonly aiProgram: string | null;
  readonly model: string | null;
  readonly effort: ReasoningEffort | null;
  /** 没取到就是 null。 */
  readonly sessionId: string | null;
  /** 只有认得出的那几样，见 `pickLaunchArgs`。 */
  readonly launchArgs: readonly string[];
  readonly cwd: string;
}

const NAME = /^[a-z][a-z0-9_-]{0,63}$/u;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const oneOf = (...values: readonly string[]) => (value: string): boolean => values.includes(value);

const isModel = (value: string): boolean => FixedModelIdSchema.safeParse(value).success;
const isEffort = (value: string): boolean => ReasoningEffortSchema.safeParse(value).success;

/** 带值的参数，值也要认得出才留。 */
const VALUE_FLAGS: ReadonlyMap<string, (value: string) => boolean> = new Map([
  ["--model", isModel],
  ["--effort", isEffort],
  ["--agent", (value: string) => NAME.test(value)],
  ["--permission-mode", oneOf("default", "acceptEdits", "auto", "bypassPermissions", "dontAsk", "plan")],
  ["--mode", oneOf("auto", "default", "plan")],
  ["--sandbox", oneOf("read-only", "workspace-write", "danger-full-access")],
  ["--ask-for-approval", oneOf("untrusted", "on-failure", "on-request", "never")],
]);
const SWITCHES: ReadonlySet<string> = new Set(["--dangerously-skip-permissions", "--no-failover"]);
const SESSION_FLAGS = ["--session-id", "--resume"] as const;

interface FlagValue { readonly flag: string; readonly value: string; readonly next: number; }

/** `--x 值` 和 `--x=值` 两种写法；没有值返回 null。 */
function readFlagValue(argv: readonly string[], index: number): FlagValue | null {
  const arg = argv[index] ?? "";
  const equals = arg.indexOf("=");
  if (arg.startsWith("--") && equals > 0) return { flag: arg.slice(0, equals), value: arg.slice(equals + 1), next: index + 1 };
  const value = argv[index + 1];
  return value === undefined ? null : { flag: arg, value, next: index + 2 };
}

/**
 * 从启动参数里只挑出重新起起来用得上的几样，认不出的一律不留：
 * 首条提示、凭证、环境变量都在「认不出」里，新加的参数默认也不留。
 */
export function pickLaunchArgs(argv: readonly string[]): readonly string[] {
  const kept: string[] = [];
  let index = 0;
  while (index < argv.length) {
    const arg = argv[index] ?? "";
    const found = readFlagValue(argv, index);
    if (SWITCHES.has(arg)) kept.push(arg);
    if (found !== null && VALUE_FLAGS.has(found.flag)) {
      if (VALUE_FLAGS.get(found.flag)?.(found.value) === true) kept.push(found.flag, found.value);
      index = found.next;
    } else index += 1;
  }
  return kept;
}

function valueOf(args: readonly string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  return at < 0 ? undefined : args[at + 1];
}

/** 启动参数里写着的对话编号；`--resume` 后面也可能是一段搜索词，所以只认 UUID。 */
export function readSessionIdFromArgs(argv: readonly string[]): string | null {
  for (let index = 0; index < argv.length; index += 1) {
    const found = readFlagValue(argv, index);
    if (found !== null && SESSION_FLAGS.some((flag) => flag === found.flag) && UUID.test(found.value)) return found.value;
  }
  return null;
}

function firstValid<T>(schema: { readonly safeParse: (raw: unknown) => { readonly success: true; readonly data: T } | { readonly success: false } }, candidates: readonly (string | undefined)[]): T | null {
  for (const candidate of candidates) {
    const parsed = schema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return null;
}

export interface ClosedRecordInput {
  readonly terminal: Pick<HerdrTerminal, "argv" | "labels" | "cwd">;
  readonly member: Pick<WorkGroupMemberRecord, "aiProgram" | "model">;
  readonly issueNumber: number;
  /** 后台现查到的对话编号；他中途换过对话的话，比启动参数里的准。 */
  readonly sessionId: string | null;
  readonly closedAt: string;
}

/** 只写下面列出的几样；标签、启动参数、环境变量的原文都不进来。 */
export function buildClosedRecord({ terminal, member, issueNumber, sessionId, closedAt }: ClosedRecordInput): ClosedMemberRecord {
  const { argv, labels } = terminal;
  const launchArgs = pickLaunchArgs(argv);
  const model = firstValid(FixedModelIdSchema, [valueOf(launchArgs, "--model"), labels["orca.model"], member.model]);
  return {
    closedAt, issueNumber, model, launchArgs, cwd: posix.normalize(terminal.cwd),
    aiProgram: firstValid(AiProgramIdSchema, [member.aiProgram, labels["orca.provider"]]),
    effort: firstValid(ReasoningEffortSchema, [valueOf(launchArgs, "--effort"), labels["orca.effort"]]) ?? parseModelMetadata(model).effort,
    sessionId: firstValid(ConversationSessionIdSchema, [sessionId ?? undefined, readSessionIdFromArgs(argv) ?? undefined]),
  };
}
