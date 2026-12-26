import { describe, expect, it } from "vitest";
import {
  advanceTurnStarterCursor,
  classifyClaudeTurnStarterRecord,
  createEmptyTurnStarterCursor,
  extractLastTurnStarterFromTail,
  isHcFromEnvelopeMessage,
  observationFromTurnStarterCursor,
} from "./claude-turn-starter.ts";

describe("isHcFromEnvelopeMessage", () => {
  it.each([
    { label: "单条闭合的 AI 转发外壳", text: '<hc from="t3 lead">请跑测试</hc>', expected: true },
    { label: "带额外属性且属性里有 >", text: '<hc from="t1" reach="a > b">\n[orca-board:role] worker\n任务\n</hc>', expected: true },
    { label: "产品发送外壳", text: '<hc from="orca-board">提醒内容</hc>', expected: true },
    { label: "嵌套外壳", text: '<hc from="t3 lead">outer <hc from="t4">inner</hc> tail</hc>', expected: true },
    { label: "多条连续外壳", text: '<hc from="t1">a</hc>\n<hc from="t2">b</hc>', expected: true },
    { label: "未闭合的转发外壳", text: '<hc from="t9 lead">没收尾', expected: true },
    { label: "单引号属性", text: "<hc from='t5 lead'>hi</hc>", expected: true },
    { label: "人话中引用了外壳", text: '照这段回他：<hc from="t7 lead">先别合并</hc> 就行', expected: false },
    { label: "外壳后跟着人自己写的话", text: '<hc from="t1">引用</hc> 这是我的问题', expected: false },
    { label: "相似但不是 hc 标签", text: "<hcx>not hc</hcx>", expected: false },
    { label: "没有 from 属性", text: "<hc>正文</hc>", expected: false },
    { label: "普通人话", text: "进度怎么样？", expected: false },
  ])("$label → $expected", ({ text, expected }) => {
    expect(isHcFromEnvelopeMessage(text)).toBe(expected);
  });
});

describe("classifyClaudeTurnStarterRecord", () => {
  it("区分人发、后台通知、AI 转发与应忽略的记录", () => {
    expect(classifyClaudeTurnStarterRecord({ type: "user", message: { role: "user", content: "进度如何？" } })).toBe("human");
    expect(classifyClaudeTurnStarterRecord({ type: "user", message: { role: "user", content: "<command-name>/status</command-name>" } })).toBe("human");
    expect(classifyClaudeTurnStarterRecord({ type: "user", message: { role: "user", content: "<pasted_content>贴进来的问题</pasted_content>" } })).toBe("human");
    expect(classifyClaudeTurnStarterRecord({ type: "user", message: { role: "user", content: [{ type: "image", source: {} }] } })).toBe("human");
    expect(classifyClaudeTurnStarterRecord({
      type: "user",
      message: { role: "user", content: "<system-reminder>sys</system-reminder>\n请回答" },
    })).toBe("human");

    expect(classifyClaudeTurnStarterRecord({
      type: "user",
      message: { role: "user", content: "<task-notification><task-id>w1</task-id></task-notification>" },
    })).toBe("background");
    expect(classifyClaudeTurnStarterRecord({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "  <task-notification><task-id>w2</task-id></task-notification>" }] },
    })).toBe("background");

    expect(classifyClaudeTurnStarterRecord({
      type: "user",
      message: { role: "user", content: '<hc from="t3 lead">[orca-board:role] worker\n派活</hc>' },
    })).toBe("relayed");
    expect(classifyClaudeTurnStarterRecord({
      type: "user",
      message: { role: "user", content: '<system-reminder>sys</system-reminder>\n<hc from="t3 lead">hi</hc>' },
    })).toBe("relayed");

    expect(classifyClaudeTurnStarterRecord({ type: "user", isMeta: true, message: { content: "meta" } })).toBeNull();
    expect(classifyClaudeTurnStarterRecord({ type: "user", isSidechain: true, message: { content: "side" } })).toBeNull();
    expect(classifyClaudeTurnStarterRecord({ type: "user", isCompactSummary: true, message: { content: "cmp" } })).toBeNull();
    expect(classifyClaudeTurnStarterRecord({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    })).toBeNull();
    expect(classifyClaudeTurnStarterRecord({
      type: "user",
      message: { role: "user", content: "<local-command-stdout>ok</local-command-stdout>" },
    })).toBeNull();
    expect(classifyClaudeTurnStarterRecord({ type: "assistant", message: { content: "reply" } })).toBeNull();
    expect(classifyClaudeTurnStarterRecord({ type: "queue-operation", content: "queued" })).toBeNull();
  });

  it("复用 queued_command 附件判断规则", () => {
    expect(classifyClaudeTurnStarterRecord({
      type: "attachment",
      attachment: { type: "queued_command", origin: { kind: "human" }, prompt: "继续处理" },
    })).toBe("human");
    expect(classifyClaudeTurnStarterRecord({
      type: "attachment",
      attachment: { type: "queued_command", origin: { kind: "human" }, commandMode: "task-notification", prompt: "done" },
    })).toBe("background");
    expect(classifyClaudeTurnStarterRecord({
      type: "attachment",
      attachment: { type: "queued_command", origin: { kind: "task-notification" }, prompt: "done" },
    })).toBe("background");
    expect(classifyClaudeTurnStarterRecord({
      type: "attachment",
      attachment: { type: "queued_command", origin: { kind: "human" }, prompt: '<hc from="t2 lead">派活</hc>' },
    })).toBe("relayed");
    expect(classifyClaudeTurnStarterRecord({
      type: "attachment",
      attachment: { type: "environment" },
    })).toBeNull();
  });
});

describe("extractLastTurnStarterFromTail", () => {
  it("从末尾回扫跳过 tool_result 与 assistant，并按 UTF-8 字节算准确偏移", () => {
    const line1 = `${JSON.stringify({ type: "user", message: { role: "user", content: "初始问题" } })}\n`;
    const line2 = `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "好的" }] } })}\n`;
    const line3 = `${JSON.stringify({ type: "user", message: { role: "user", content: "请继续确认中文偏移" } })}\n`;
    const line4 = `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "完成" }] } })}\n`;
    const line5 = `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "已确认。" }] } })}\n`;
    const full = Buffer.from(line1 + line2 + line3 + line4 + line5, "utf8");
    const expectedOffset = Buffer.byteLength(line1 + line2, "utf8");

    expect(extractLastTurnStarterFromTail(full, { inode: "1:42", sizeBytes: full.length })).toEqual({
      starter: "human",
      inode: "1:42",
      byteOffset: expectedOffset,
    });
  });

  it("截断的尾部跳过首行半截记录，无合法起头则返回 null", () => {
    const line1 = `${JSON.stringify({ type: "user", message: { role: "user", content: "可能被截断" } })}\n`;
    const line2 = `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: "reply" } })}\n`;
    const tail = Buffer.from(line1 + line2, "utf8");
    expect(
      extractLastTurnStarterFromTail(tail, { inode: "1:99", sizeBytes: tail.length + 500 }),
    ).toBeNull();
  });

  it("后台通知覆盖更早的人发话，返回后台通知的偏移", () => {
    const line1 = `${JSON.stringify({ type: "user", message: { role: "user", content: "开始等候" } })}\n`;
    const line2 = `${JSON.stringify({ type: "user", message: { role: "user", content: "<task-notification><task-id>w1</task-id></task-notification>" } })}\n`;
    const line3 = `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: "继续等候" } })}\n`;
    const full = Buffer.from(line1 + line2 + line3, "utf8");
    expect(extractLastTurnStarterFromTail(full, { inode: "1:7", sizeBytes: full.length })).toEqual({
      starter: "background",
      inode: "1:7",
      byteOffset: Buffer.byteLength(line1, "utf8"),
    });
  });

  it("线性外壳解析挡住属性值里的 from= 和大量未闭合引号", () => {
    expect(isHcFromEnvelopeMessage('<hc note="from=fake">普通话</hc>')).toBe(false);
    const startedMs = performance.now();
    expect(isHcFromEnvelopeMessage("<hc a='".repeat(500))).toBe(false);
    expect(performance.now() - startedMs).toBeLessThan(100);
  });

  it("增量游标保留未换行的半截记录，并在答到一半夹通知时记住已回答的人发话", () => {
    const human = `${JSON.stringify({ type: "user", timestamp: "2026-12-26T00:00:01.000Z", message: { role: "user", content: "进度？" } })}\n`;
    const notify = `${JSON.stringify({ type: "user", timestamp: "2026-12-26T00:00:02.000Z", message: { role: "user", content: "<task-notification><task-id>w1</task-id></task-notification>" } })}\n`;
    const reply = `${JSON.stringify({ type: "assistant", timestamp: "2026-12-26T00:00:03.000Z", message: { role: "assistant", content: "顺利。" } })}\n`;
    const half = '{"type":"user","message":{"role":"user","content":"未';
    const part1 = Buffer.from(human + notify + reply + half, "utf8");

    const c1 = advanceTurnStarterCursor(createEmptyTurnStarterCursor("1:5", 0), part1, 0);
    expect(c1.scannedOffset).toBe(Buffer.byteLength(human + notify + reply, "utf8"));
    expect(observationFromTurnStarterCursor(c1)).toMatchObject({
      starter: "background",
      inode: "1:5",
      byteOffset: Buffer.byteLength(human, "utf8"),
      hasAssistantAfter: true,
      answeredHumanByteOffset: 0,
      answeredNonHumanByteOffset: Buffer.byteLength(human, "utf8"),
    });

    const tailLine = Buffer.from(`${half}写完"}}\n`, "utf8");
    const c2 = advanceTurnStarterCursor(c1, tailLine, c1.scannedOffset);
    expect(c2.scannedOffset).toBe(c1.scannedOffset + tailLine.length);
  });

  it("未答复的新人话不更新 answeredHumanByteOffset，且不把 hasAssistantAfter 标为 true", () => {
    const h1 = `${JSON.stringify({ type: "user", message: { role: "user", content: "第一问" } })}\n`;
    const a1 = `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: "第一答" } })}\n`;
    const h2 = `${JSON.stringify({ type: "user", message: { role: "user", content: "第二问" } })}\n`;
    const buf = Buffer.from(h1 + a1 + h2, "utf8");
    const cursor = advanceTurnStarterCursor(createEmptyTurnStarterCursor("1:8", 0), buf, 0);
    expect(observationFromTurnStarterCursor(cursor)).toMatchObject({
      starter: "human",
      byteOffset: Buffer.byteLength(h1 + a1, "utf8"),
      hasAssistantAfter: false,
      answeredHumanByteOffset: 0,
    });
  });

  it("性质：任意长度未闭合 <hc ...> 输入在有限时间内完成", () => {
    for (let n = 1; n <= 80; n += 1) {
      const startedMs = performance.now();
      expect(isHcFromEnvelopeMessage(`<hc from ${"a".repeat(n)}`)).toBe(false);
      expect(isHcFromEnvelopeMessage(`<hc from="t1">${"x".repeat(n)} <hc ${"b".repeat(n)}' y</hc>`)).toBe(true);
      expect(performance.now() - startedMs).toBeLessThan(100);
    }
  });
});
