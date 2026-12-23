/** 答复「要你定」的命令（orca work-group answer）的中文文案。 */
export const part = {
  "work_group_answer.command_summary": "答复「要你定」：送到报这件事的 AI，并记下已答",
  "work_group_answer.answered": "已答复 {entryId}，已送到 {terminal}",
  "work_group_answer.recorded": "已记下 {entryId} 的答复，没有另外发送",
  "work_group_answer.already_answered": "{entryId} 在 {at} 已答过，这次没有发送。上次的答复：{text}\n要改主意，直接给这个 AI 发消息。",
  "work_group_answer.superseded": "问法已改，这次没有发送。请看过最新的问法再答 {entryId}（第 {version} 版）：\n{question}\n选项：\n{options}\n推荐：{recommendation}",
} as const;

declare module "../src/message-parts.ts" {
  interface ZhCnMessageParts {
    readonly work_group_answer: typeof part;
  }
}
