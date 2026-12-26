// 不变式（#1998）：标不标新回复只看「上次停下以后有没有人问过」。人早先打的命令、打断、后台那轮什么时候
// 读到对话记录，都不算新的提问；人在后台那轮里插话、话带大截图，都算。派工开场白不是人问的。
import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NOTIFICATION,
  WAIT_REC,
  runTurnStarterCleanups,
  startBoardWithTranscript,
  startLiaison,
  type Liaison,
} from "./background-wait-turn-starter-test-fixture.ts";

afterEach(runTurnStarterCleanups);

/** 挂着一条后台等候停下的对接，上一轮是后台叫醒的。 */
async function startWaitingLiaison() {
  const ai = await startLiaison();
  await ai.report("working", {});
  ai.user(NOTIFICATION);
  ai.reply("继续等。");
  await ai.report("done", { wait0: WAIT_REC });
  await ai.readTranscript();
  expect(ai.status()).toBe("working");
  return ai;
}

/** 后台命令跑完把它叫醒，它答一句、又挂上一条。 */
async function wakeByBackground(ai: Liaison): Promise<void> {
  ai.user(NOTIFICATION);
  await ai.report("working", {});
  expect(ai.status()).toBe("working");
  ai.reply("收到，继续等。");
  await ai.report("done", { wait9: WAIT_REC });
  await ai.readTranscript();
  await ai.readTranscript();
}

describe("没有人问过：后台叫醒的一轮保持处理中", () => {
  it("之前打过 /compact", async () => {
    const ai = await startWaitingLiaison();
    await ai.report("working", { wait0: WAIT_REC });
    ai.write({ type: "user", isCompactSummary: true, message: { role: "user", content: "摘要" } });
    ai.user("<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>");
    ai.user("<local-command-stdout>Compacted</local-command-stdout>");
    await ai.report("done", { wait0: WAIT_REC });
    await ai.readTranscript();
    await wakeByBackground(ai);
    expect(ai.status()).toBe("working");
  });

  it("之前那一轮被按 Esc 打断", async () => {
    const ai = await startWaitingLiaison();
    ai.user(NOTIFICATION);
    await ai.report("working", {});
    ai.reply("处理中");
    ai.user([{ type: "text", text: "[Request interrupted by user]" }]);
    await ai.report("done", { wait0: WAIT_REC });
    await ai.readTranscript();
    await wakeByBackground(ai);
    expect(ai.status()).toBe("working");
  });

  it("上一轮人问过、后台没换，停下后还没来得及读对话记录就被叫醒", async () => {
    const ai = await startWaitingLiaison();
    ai.user("进度怎么样？");
    await ai.report("working", { wait0: WAIT_REC });
    ai.reply("顺利。");
    await ai.report("done", { wait0: WAIT_REC });
    expect(ai.status()).toBe("new_reply");
    await wakeByBackground(ai);
    expect(ai.status()).toBe("working");
  });

  it("新开的 AI 第一问没挂后台、还没读到对话记录就被后台叫醒", async () => {
    let mode: "located" | "empty" = "empty";
    const ai = await startLiaison(() => mode);
    mode = "located";
    ai.user("第一问");
    await ai.report("working", {});
    ai.reply("第一答");
    await ai.report("done", {});
    await wakeByBackground(ai);
    expect(ai.status()).toBe("working");
  });

  it("开头是派工开场白，这一轮只说一句在跑", async () => {
    const ai = await startLiaison();
    ai.user("[orca-board:role] worker.simple orca-board-1\n跑一遍测试");
    await ai.report("working", {});
    ai.reply("在跑");
    await ai.report("done", { wait: WAIT_REC });
    await ai.readTranscript();
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it.each([
    ["普通文字", "内部自动检查"],
    ["纯图片", [{ type: "image", source: {} }]],
  ] as const)("记录里来源字段写明不是 human（%s），即使不是斜杠命令也不算人发话", async (...[, content]) => {
    const ai = await startWaitingLiaison();
    ai.write({ type: "user", origin: { kind: "internal" }, message: { role: "user", content } });
    await ai.report("working", {});
    ai.reply("已核对，继续等。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it("这一轮打的是 /compact，即使记录带 origin.kind 为 human 也不算人发问", async () => {
    const ai = await startWaitingLiaison();
    await ai.report("working", {});
    ai.write({
      type: "user",
      origin: { kind: "human" },
      message: {
        role: "user",
        content: "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>",
      },
    });
    ai.write({ type: "user", isCompactSummary: true, origin: { kind: "human" }, message: { role: "user", content: "摘要" } });
    ai.user("<local-command-stdout>Compacted</local-command-stdout>");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it("本机对话记录里只有压缩摘要和回复、挂着等候停下：读完收口后，改标题不再反复重读对话文件", async () => {
    const { board, herdr, clock, filePath, reads, currentAgent } = await startBoardWithTranscript(() => "located");
    await vi.waitFor(() => {
      expect(reads.started).toBeGreaterThan(0);
      expect(reads.inFlight).toBe(0);
    });
    clock.ms += 1_000;
    writeFileSync(
      filePath,
      [
        JSON.stringify({ type: "user", isCompactSummary: true, timestamp: new Date(clock.ms).toISOString(), message: { role: "user", content: "摘要" } }),
        JSON.stringify({ type: "assistant", timestamp: new Date(clock.ms + 10).toISOString(), message: { role: "assistant", content: "继续等。" } }),
      ].join("\n") + "\n",
      "utf8",
    );
    await herdr.emit("status", "t1", { status: { state: "working", app: "claude-code" }, reported: true, status_ms: clock.ms });
    clock.ms += 1_000;
    await herdr.emit("status", "t1", { status: { state: "done", app: "claude-code" }, records: { wait1: WAIT_REC }, reported: true, status_ms: clock.ms });
    await board.pollMachinesOnce();
    await vi.waitFor(() => { expect(reads.inFlight).toBe(0); });
    const settledReads = reads.started;
    for (let idx = 1; idx <= 3; idx += 1) {
      await herdr.emit("title", "t1", { title: `T-${String(idx)}` });
    }
    await vi.waitFor(() => {
      expect(currentAgent().activity).toBe("T-3");
      expect(currentAgent().status).toBe("working");
      expect(reads.inFlight).toBe(0);
    });
    expect(reads.started).toBe(settledReads);
  });
});

describe("有人问过：标新回复", () => {
  it("后台叫醒的那轮里人插话，插话之前刚读过一次对话记录", async () => {
    const ai = await startWaitingLiaison();
    ai.user(NOTIFICATION);
    await ai.report("working", {});
    await ai.readTranscript();
    ai.write({ type: "attachment", attachment: { type: "queued_command", origin: { kind: "human" }, prompt: "进度怎么样？" } });
    ai.reply("进展顺利。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });

  it("人问完、AI 还没开口就插进一条后台通知，这时刚读过一次对话记录", async () => {
    const ai = await startWaitingLiaison();
    ai.user("进度怎么样？");
    await ai.report("working", { wait0: WAIT_REC });
    ai.midTurnNotification();
    await ai.readTranscript();
    ai.reply("进展顺利。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });

  it("问第一句时对话记录一直读不到，答完停下以后才读到这一问", async () => {
    let mode: "located" | "fail" = "fail";
    const ai = await startLiaison(() => mode);
    ai.user("第一问");
    await ai.report("working", {});
    ai.reply("第一答");
    await ai.report("done", { wait: WAIT_REC });
    mode = "located";
    await ai.readTranscript();
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });

  it("两次读取之间这一轮写了八兆", async () => {
    const ai = await startWaitingLiaison();
    ai.user("进度怎么样？");
    await ai.report("working", { wait0: WAIT_REC });
    for (let i = 0; i < 10; i += 1) ai.toolResult(800_000);
    ai.reply("看完了。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await ai.readTranscript();
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });

  it("后台那轮读过 4MB 以上以后，人才插话", async () => {
    const ai = await startWaitingLiaison();
    ai.user(NOTIFICATION);
    await ai.report("working", {});
    for (let i = 0; i < 7; i += 1) ai.toolResult(800_000);
    ai.write({
      type: "attachment",
      attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt: "进度怎么样？" },
    });
    ai.reply("顺利。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });

  // 记录形状照 Claude Code 实际写的：人打的技能命令带 `origin.kind: "human"`，内置的 /compact 这类不带。
  it.each([
    ["带参数", "<command-message>grilling</command-message>\n<command-name>/grilling</command-name>\n<command-args>这个方案行不行</command-args>"],
    ["不带参数", "<command-message>askuserquestion</command-message>\n<command-name>/askuserquestion</command-name>"],
  ])("人用技能命令发问（%s）", async (...[, content]) => {
    const ai = await startWaitingLiaison();
    ai.write({ type: "user", origin: { kind: "human" }, message: { role: "user", content } });
    ai.write({ type: "user", isMeta: true, message: { role: "user", content: [{ type: "text", text: "Base directory for this skill: /srv/skills/demo" }] } });
    await ai.report("working", {});
    ai.reply("行，理由如下。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });

  it("人停着时发话，AI 开工前这句话已经读到过", async () => {
    const ai = await startWaitingLiaison();
    ai.user("进度怎么样？");
    await ai.readTranscript();
    await ai.report("working", { wait0: WAIT_REC });
    ai.reply("进展顺利。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });

  it("人发的话带一张超过 1MB 的截图", async () => {
    const ai = await startWaitingLiaison();
    ai.user([
      { type: "text", text: "看这张图" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "a".repeat(1_100_000) } },
    ]);
    await ai.report("working", {});
    ai.reply("看到了。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });
});
