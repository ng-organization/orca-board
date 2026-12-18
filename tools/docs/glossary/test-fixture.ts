import type { GlossaryCheckSource } from "./check-glossary.ts";

export const SAMPLE_GLOSSARY = [
  "# 词汇表",
  "",
  "项目核心概念说明。",
  "",
  "## 人与交互",
  "",
  "**交办人**：",
  "最后拍板的人。",
  "_别说_：老板、用户",
  "",
  "**对话**：",
  "一来一回的全部内容。",
  "_别说_：会话记录、聊天记录、transcript",
  "",
  "**问题**：",
  "要交办人拿主意的一件事。",
  "_别说_：题、道题、提问",
  "",
  "**提醒**：",
  "卡住或干完时告诉交办人的那一下。",
  "_别说_：通知、notification",
  "",
  "**看板**：",
  "交办人看和管的界面。",
  "_别说_：前端、GUI、面板",
  "",
  "**终端**：",
  "跑程序或 AI 的终端。",
  "_别说_：窗格、pane、标签页",
  "",
  "**答题卡**：",
  "看板上集中回答问题的地方（本词条无别说行，仍作为正式词受保护）。",
].join("\n");

export function createMemoryGlossarySource(
  files: Readonly<Record<string, string | null>>,
  glossaryPath = "GLOSSARY.md",
  baseFiles?: Readonly<Record<string, string | null>>,
): GlossaryCheckSource {
  return {
    glossaryPath,
    listRepoFiles: () => Promise.resolve(Object.keys(files)),
    readFileText: (filePath) => Promise.resolve(files[filePath] ?? null),
    ...(baseFiles !== undefined
      ? { readBaseFileText: (filePath: string) => Promise.resolve(baseFiles[filePath] ?? null) }
      : {}),
  };
}
