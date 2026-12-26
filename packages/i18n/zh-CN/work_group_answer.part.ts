import type {} from "../src/message-parts.ts";

/** 回答「等你定」的问题（orca work-group answer）的中文文案。 */
export const part = {
  "work_group_answer.command_summary": "回答「等你定」的问题：送达问这件事的 AI，并标为已回答",
  "work_group_answer.answered": "已回答 {entryId}，已送达 {terminal}",
  "work_group_answer.recorded": "{entryId} 已标为已回答，没有另外发送",
  "work_group_answer.already_answered": "{entryId} 已在 {at} 回答过，这次没有发送。上次的回答：{text}\n要更改，直接给这个 AI 发消息。",
  "work_group_answer.superseded": "问题已更新，这次没有发送。请查看新问题后重新回答 {entryId}（第 {version} 版）：\n{question}\n选项：\n{options}\n推荐：{recommendation}",
  "work_group_answer.pending": "已收下 {entryId} 的回答，将在 {sendAt} 发送。",
  "work_group_answer.not_found": "已记录 {entryId} 未找到之前的回答。",
} as const;

declare module "../src/message-parts.ts" {
  interface ZhCnMessageParts {
    readonly work_group_answer: typeof part;
  }
}
