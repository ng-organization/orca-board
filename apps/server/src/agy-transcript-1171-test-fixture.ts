// #1171 验收测试共用的 agy 对话记录造数，照本机 agy（antigravity-cli）transcript.jsonl 实测的字段写：
// - 每轮 PLANNER_RESPONSE 顶层带 model、input_tokens、cache_read_tokens、output_tokens（实测有的记录不带 model）；
// - USER_INPUT / GENERIC / ERROR_MESSAGE 不带 token 统计。
// 上下文已用 = 最新一条带 token 统计的 PLANNER_RESPONSE 的 input_tokens + cache_read_tokens（不带 cache_read_tokens 按 0 算）。
import type { JsonRecord } from "./header-telemetry-940-test-fixture.ts";

const T0_MS = Date.parse("2026-12-22T12:00:00.000Z");
const at = (step: number): string => new Date(T0_MS + step * 7_000).toISOString().replace(/\.\d{3}Z$/u, "Z");

export interface PlannerTokens {
  /** 不给就不写 model 字段（实测有这种记录）。 */
  readonly model?: string;
  readonly input: number;
  /** 不给就不写 cache_read_tokens 字段。 */
  readonly cacheRead?: number;
  readonly output: number;
}

function agyOwner(step: number, text: string): JsonRecord {
  return { step_index: step, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at(step), content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` };
}

/** 一轮 AI 回复：正文 text，可带一个工具调用（toolCall 给工具名）。 */
export function agyPlanner(step: number, tokens: PlannerTokens, text: string, toolCall?: string): JsonRecord {
  return {
    step_index: step, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at(step),
    ...(tokens.model !== undefined ? { model: tokens.model } : {}),
    input_tokens: tokens.input,
    ...(tokens.cacheRead !== undefined ? { cache_read_tokens: tokens.cacheRead } : {}),
    output_tokens: tokens.output,
    thinking: `Planning step ${String(step)}.`, content: text,
    ...(toolCall !== undefined ? { tool_calls: [{ name: toolCall, args: { CommandLine: "pnpm run check:layout", Cwd: "/tmp/work" } }] } : {}),
  };
}

function agyToolResult(step: number, text: string): JsonRecord {
  return { step_index: step, source: "MODEL", type: "GENERIC", status: "DONE", created_at: at(step), content: text };
}

function agyCapacityError(step: number): JsonRecord {
  const error = "API error (attempt 1): UNAVAILABLE (code 503): No capacity available for model on the server";
  return { step_index: step, source: "SYSTEM", type: "ERROR_MESSAGE", status: "DONE", error, created_at: at(step), content: `Error: ${error}` };
}

/** 一段多轮对话：每轮「交办人一句 → AI 带 token 统计的回复（含一次工具调用）→ 工具结果」，最后一轮的 token 由调用方给。 */
export function agyRounds(model: string, earlier: readonly PlannerTokens[], latest: PlannerTokens): readonly JsonRecord[] {
  const rounds = [...earlier, latest];
  return rounds.flatMap((tokens, i) => [
    agyOwner(i * 3, `Round ${String(i + 1)}: keep running the #1171 checks and paste any failure.`),
    agyPlanner(i * 3 + 1, { model, ...tokens }, `Round ${String(i + 1)}: running the layout check first.`, "run_command"),
    agyToolResult(i * 3 + 2, `Exit code: 0\nOutput: layout ok (round ${String(i + 1)})`),
  ]);
}

/**
 * 最新一条带 token 统计的回复之后，又写了一大串不带 token 统计的记录（模型没容量报错 + 交办人反复贴长日志重试），
 * 字节数远超看板读对话时末尾一次读的 256KB、块数也超过一页 50 条：只读末尾的话找不到用量，必须往前回扫。
 */
export function agyLongTailAfter(head: readonly JsonRecord[], retries: number): readonly JsonRecord[] {
  const pasted = [...Array(48).keys()].map((i) => `[ci] step ${String(i)}: retrying install of playwright-core 1.65.1 (cache miss)`).join("\n");
  const tail = [...Array(retries).keys()].map((i) => {
    const step = head.length + i * 2;
    return [agyCapacityError(step), agyOwner(step + 1, `Still failing, log below (retry ${String(i + 1)}):\n${pasted}`)];
  });
  return [...head, ...tail.flat()];
}
