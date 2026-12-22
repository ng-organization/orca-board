import { ConversationSessionIdSchema, type ConversationBlock } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { createAgyConversationReader } from "../adapters/agy-reader.ts";
import { applyJsonlLinesToState, createBlockStreamState } from "../service/conversation-parser.ts";
import { ConversationOutputStore } from "../service/conversation-output-store.ts";

// #1173 验收标准第 3 条（回显一半）：agy 把斜杠命令的展开信息写进用户消息的 <ADDITIONAL_METADATA>
// （照本机 agy 对话记录的真实格式：「/<名字> is a [Slash Command]:」后跟 <SKILL>… invoked the (<名字>) skill …</SKILL>，
// 内含技能文件路径和正文）。agy-reader 要认出它，给那条交办人的话打上和 Claude 一样的 loadedSkill，
// 气泡下面才会显示「已加载技能 <名字>」；路径和技能正文不能漏进对话块。路径、正文都是造的。

const SESSION_ID = ConversationSessionIdSchema.parse("agy-sess-1173");
const PREAMBLE = "The user has mentioned some items in the form @[ITEM]. Here is extra information about the items that were mentioned by the user, in the order that they appear:";

function slashMetadata(name: string): string {
  return [
    "<ADDITIONAL_METADATA>",
    "The current local time is: 2026-12-22T02:00:03-08:00.",
    "",
    PREAMBLE,
    "",
    `/${name} is a [Slash Command]:`,
    `<SKILL>The user has explicitly invoked the (${name}) skill. You must strictly follow the instructions in this skill to process their request. The path to the skill file is:`,
    `/home/example/.agents/skills/${name}/SKILL.md`,
    "Here are its contents:",
    `# ${name}`,
    "",
    "SKILL_BODY_1173 write everything down before stopping.",
    "</SKILL>",
    "</ADDITIONAL_METADATA>",
  ].join("\n");
}

const TIME_ONLY_METADATA = "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-22T02:00:09-08:00.\n</ADDITIONAL_METADATA>";

function ownerStep(index: number, request: string, metadata: string): string {
  return JSON.stringify({
    step_index: index, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE",
    created_at: `2026-12-22T10:00:0${String(index)}Z`, content: `<USER_REQUEST>\n${request}\n</USER_REQUEST>\n${metadata}`,
  });
}

function aiStep(index: number, text: string): string {
  return JSON.stringify({
    step_index: index, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE",
    created_at: `2026-12-22T10:00:0${String(index)}Z`, content: text,
  });
}

function parseAll(lines: readonly string[]): readonly ConversationBlock[] {
  const state = createBlockStreamState();
  let offset = 0;
  const slices = lines.map((text) => {
    const start = offset;
    offset += Buffer.byteLength(`${text}\n`, "utf8");
    return { text, startOffset: start, endOffset: offset, oversized: false };
  });
  applyJsonlLinesToState({
    lines: slices, state, reader: createAgyConversationReader(), agentId: "m1:t7", sessionId: SESSION_ID,
    filePath: "/tmp/agy-1173/transcript.jsonl", fullFilePath: null, outputStore: new ConversationOutputStore(),
    deliveryMatcher: null, nowMs: 1_000,
  });
  return state.blocks;
}

const owners = (blocks: readonly ConversationBlock[]) => blocks.filter((block) => block.kind === "owner_message");

describe("#1173 验收第 3 条：agy 用户消息里的斜杠命令展开信息变成「已加载技能」", () => {
  it("/compact-handoff 收尾：气泡文字是交办人打的那句，loadedSkill 是 compact-handoff", () => {
    const blocks = parseAll([
      ownerStep(1, "/compact-handoff 收尾", slashMetadata("compact-handoff")),
      aiStep(2, "REPLY_1173 交接文档写好了。"),
    ]);
    expect(owners(blocks)).toEqual([
      expect.objectContaining({ kind: "owner_message", text: "/compact-handoff 收尾", loadedSkill: "compact-handoff" }),
    ]);
  });

  it("不带参数的 /plain-talk 同样打上 loadedSkill，紧跟着的普通消息不受影响", () => {
    const blocks = parseAll([
      ownerStep(1, "/plain-talk", slashMetadata("plain-talk")),
      aiStep(2, "REPLY_1173 好。"),
      ownerStep(3, "再说一遍结论", TIME_ONLY_METADATA),
    ]);
    const [first, second] = owners(blocks);
    expect(first).toMatchObject({ text: "/plain-talk", loadedSkill: "plain-talk" });
    expect(second).toMatchObject({ text: "再说一遍结论" });
    expect(second).not.toHaveProperty("loadedSkill");
  });

  it("只有时间等普通附加信息、没有斜杠命令展开的消息不打 loadedSkill", () => {
    const blocks = parseAll([ownerStep(1, "/tmp/build.log 看一下", TIME_ONLY_METADATA)]);
    const [only] = owners(blocks);
    expect(only).toMatchObject({ text: "/tmp/build.log 看一下" });
    expect(only).not.toHaveProperty("loadedSkill");
  });

  it("技能文件路径和技能正文都不进对话块", () => {
    const raw = JSON.stringify(parseAll([ownerStep(1, "/compact-handoff 收尾", slashMetadata("compact-handoff"))]));
    expect(raw).toContain("compact-handoff");
    for (const leak of ["/home/example", "SKILL.md", "SKILL_BODY_1173", "is a [Slash Command]"]) {
      expect(raw, `对话块里不应出现 ${leak}`).not.toContain(leak);
    }
  });
});
