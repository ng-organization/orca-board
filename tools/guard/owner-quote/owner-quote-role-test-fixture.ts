// 自造对话的写法和本机排除清单（在临时目录里按真实摆法写文件，不读本机任何真实对话）：
//   - Claude Code：<根>/projects/<项目目录>/<会话号>.jsonl，每条记录带 sessionId、cwd、timestamp；
//   - agy：<根>/brain/<会话号>/.system_generated/logs/transcript.jsonl，每一步带 created_at，交办人的话包在 <USER_REQUEST> 里；
//   - 排除清单：默认在 $XDG_CONFIG_HOME/orca-board/owner-quote-exclude.txt，每行 `session <会话号>` 或 `cwd <工作目录前缀>`。
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const ROLE_MARKER = "[orca-board:role]";
export const DAY_MS = 86_400_000;

const AI_REPLY = "好的，收到，我这就去做。";
const CLAUDE_REMINDER = "<system-reminder>当前工作目录和可用工具的说明，由程序自动附加。</system-reminder>";

const QUOTE_LENGTH = 32;
const FIRST_QUOTE_CODE_POINT = 0x5000;
const quoteIndexes = new Map<string, number>();

/**
 * 一句编出来的交办人原话：同一个名字总是同一句，不同名字一个字都不重（各占一段连续汉字），
 * 所以「查得到」只可能是因为这一句进了库，不会是别的句子碰巧像。
 */
export function fakeQuote(name: string): string {
  const index = quoteIndexes.get(name) ?? quoteIndexes.size;
  quoteIndexes.set(name, index);
  const first = FIRST_QUOTE_CODE_POINT + index * QUOTE_LENGTH;
  const chars = String.fromCodePoint(...Array.from(Array(QUOTE_LENGTH).keys(), (i) => first + i));
  return `${chars.slice(0, 15)}，${chars.slice(15)}`;
}

export function jsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

/** 交办人的一句话；at 是消息自己的时间戳（毫秒），不给就不写时间戳。 */
export interface OwnerTurn {
  readonly text: string;
  readonly at?: number;
}

export interface ClaudeConversationSpec {
  /** 文件名（不含 .jsonl）。 */
  readonly sessionId: string;
  /** 记录里写的会话号；不给就跟文件名一样。 */
  readonly recordSessionId?: string;
  readonly cwd: string;
  readonly turns: readonly OwnerTurn[];
  /** 模拟真实开头：先一条 isMeta、一条只有系统提醒的记录，第一条消息里系统提醒块排在交办人文字前面。 */
  readonly realisticOpening?: boolean;
}

export interface Conversation {
  readonly file: string;
  /** 往末尾追加一句交办人的话（加一句 AI 回话）。 */
  readonly append: (turn: OwnerTurn) => void;
}

function writeConversationFile(file: string, text: string, turns: readonly OwnerTurn[]): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
  const stamps = turns.map((t) => t.at).filter((at) => at !== undefined);
  if (stamps.length > 0) {
    const latest = new Date(Math.max(...stamps));
    utimesSync(file, latest, latest);
  }
}

export function writeClaudeConversation(root: string, spec: ClaudeConversationSpec): Conversation {
  const file = join(root, "projects", spec.cwd.replace(/[^A-Za-z0-9]/gu, "-"), `${spec.sessionId}.jsonl`);
  const record = (type: "user" | "assistant", turn: OwnerTurn, content: unknown, extra: Record<string, unknown> = {}): string =>
    jsonLine({
      type,
      ...extra,
      sessionId: spec.recordSessionId ?? spec.sessionId,
      cwd: spec.cwd,
      ...(turn.at === undefined ? {} : { timestamp: new Date(turn.at).toISOString() }),
      message: { role: type, content },
    });
  const lines = (turn: OwnerTurn, content: unknown = turn.text): string =>
    record("user", turn, content) + record("assistant", turn, [{ type: "text", text: AI_REPLY }]);
  const reminder = { type: "text", text: CLAUDE_REMINDER };
  const body = spec.turns.map((turn, i) =>
    i === 0 && spec.realisticOpening === true
      ? record("user", turn, "Caveat: local command output below.", { isMeta: true }) +
        record("user", turn, [reminder]) +
        lines(turn, [reminder, { type: "text", text: turn.text }])
      : lines(turn),
  );
  writeConversationFile(file, body.join(""), spec.turns);
  return { file, append: (turn) => { appendFileSync(file, lines(turn), "utf8"); } };
}

export function writeAgyConversation(root: string, spec: { readonly sessionId: string; readonly turns: readonly OwnerTurn[] }): Conversation {
  const file = join(root, "brain", spec.sessionId, ".system_generated", "logs", "transcript.jsonl");
  const step = (type: string, turn: OwnerTurn, content: string): string =>
    jsonLine({ type, status: "DONE", ...(turn.at === undefined ? {} : { created_at: new Date(turn.at).toISOString() }), content });
  const lines = (turn: OwnerTurn): string =>
    step("USER_INPUT", turn, `<USER_REQUEST>${turn.text}</USER_REQUEST>\n<ADDITIONAL_METADATA>cursor on line 3</ADDITIONAL_METADATA>`) +
    step("PLANNER_RESPONSE", turn, AI_REPLY);
  writeConversationFile(file, spec.turns.map(lines).join(""), spec.turns);
  return { file, append: (turn) => { appendFileSync(file, lines(turn), "utf8"); } };
}

/** 本机排除清单的默认位置：$XDG_CONFIG_HOME/orca-board/owner-quote-exclude.txt。 */
export function defaultExcludeFileIn(xdgConfigHome: string): string {
  return join(xdgConfigHome, "orca-board", "owner-quote-exclude.txt");
}

/** 把本机排除清单写到 file（默认位置或 --exclude-file 指的位置）。 */
export function writeExcludeList(file: string, lines: readonly string[]): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => `${line}\n`).join(""), "utf8");
  return file;
}
