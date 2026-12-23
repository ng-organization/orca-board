// 夹具：把真正交给 hc 的文字造成 Claude Code 和 agy 的对话记录，再交给 @orca-board/leak-scan 公开的函数去抽、去查。
// 这里只管记录长什么样，不写任何外壳配对规则。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkTextAgainstOwnerQuoteCache, extractOwnerMessagesFromConversation } from "@orca-board/leak-scan";

const AT = "2026-12-20T09:00:00.000Z";
const NOW_MS = Date.parse("2026-12-20T12:00:00.000Z");

const claudeQueuedAttachment = (text: string): unknown => ({
  type: "attachment", timestamp: AT, isSidechain: false, sessionId: "sess-demo",
  attachment: { type: "queued_command", prompt: text, origin: { kind: "human" }, commandMode: "prompt", timestamp: AT },
});

/** 同一段文字在两种 AI 的对话文件里的几种写法。 */
const RECORD_BUILDERS = {
  claudeTyped: (text: string): unknown => ({ type: "user", timestamp: AT, sessionId: "sess-demo", message: { role: "user", content: text } }),
  claudeTextBlocks: (text: string): unknown => ({ type: "user", timestamp: AT, sessionId: "sess-demo", message: { role: "user", content: [{ type: "text", text }] } }),
  claudePasted: (text: string): unknown => ({
    type: "user", timestamp: AT, sessionId: "sess-demo",
    message: { role: "user", content: `<pasted_content id="q9">${text}</pasted_content id="q9">` },
  }),
  claudeQueuedOperation: (text: string): unknown => ({ type: "queue-operation", operation: "enqueue", timestamp: AT, sessionId: "sess-demo", content: text }),
  claudeQueuedAttachment,
  agy: (text: string): unknown => ({
    type: "USER_INPUT", created_at: AT,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is noon.\n</ADDITIONAL_METADATA>`,
  }),
} as const;

export type RecordShape = keyof typeof RECORD_BUILDERS;

export const RECORD_SHAPES: readonly RecordShape[] = [
  "claudeTyped", "claudeTextBlocks", "claudePasted", "claudeQueuedOperation", "claudeQueuedAttachment", "agy",
];

function transcript(shape: RecordShape, sentTexts: readonly string[]): string {
  return sentTexts.map((text) => `${JSON.stringify(RECORD_BUILDERS[shape](text))}\n`).join("");
}

/** 原话库会从这份对话里收进去的话。 */
export function collectedOwnerTexts(shape: RecordShape, sentTexts: readonly string[]): readonly string[] {
  return extractOwnerMessagesFromConversation(shape === "agy" ? "agy" : "claude_code", transcript(shape, sentTexts));
}

const tempDirs: string[] = [];

export function removeQuoteCorpora(): void {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** 真建一个原话库：对话文件放进临时目录，返回「这段文字会不会被拦」。 */
export function buildQuoteCorpus(shape: RecordShape, sentTexts: readonly string[]): (text: string) => boolean {
  const dir = mkdtempSync(join(tmpdir(), "orca-quote-source-"));
  tempDirs.push(dir);
  const root = join(dir, "root");
  const file = shape === "agy"
    ? join(root, "brain", "sess-demo", ".system_generated", "logs", "transcript.jsonl")
    : join(root, "projects", "-demo-repo", "sess-demo.jsonl");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, transcript(shape, sentTexts), "utf8");
  return (text) => checkTextAgainstOwnerQuoteCache({ roots: [root], cacheDir: join(dir, "cache"), nowMs: NOW_MS, text }).matched;
}
