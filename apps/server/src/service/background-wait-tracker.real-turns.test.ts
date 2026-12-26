// 不变式（#1998）：上次停下以后只要有人问过，AI 答完停下就标新回复；没有人问过就不标。
// 这一轮有多长、中间夹没夹后台通知、对话记录什么时候读到，都不改变结果。
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import {
  WAIT_REC,
  appendJsonLine,
  runTurnStarterCleanups,
  startBoardWithTranscript,
} from "./background-wait-turn-starter-test-fixture.ts";

afterEach(runTurnStarterCleanups);

type Records = Readonly<Record<string, HerdrStatus>>;
type LocateMode = "located" | "empty" | "fail";

const NOTIFICATION = "<task-notification><task-id>w1</task-id><status>completed</status></task-notification>";

async function startLiaison(locate: () => LocateMode = () => "located") {
  const env = await startBoardWithTranscript(locate);
  const { board, herdr, clock, filePath, reads, currentAgent } = env;
  const write = (record: Readonly<Record<string, unknown>>): void => {
    clock.ms += 100;
    appendJsonLine(filePath, { timestamp: new Date(clock.ms).toISOString(), ...record });
  };
  const report = async (state: "working" | "done", records: Records): Promise<void> => {
    clock.ms += 100;
    await herdr.emit("status", "t1", {
      status: { state, app: "claude-code" }, records, reported: true, status_ms: clock.ms,
    });
  };
  /** 跑一轮看板的定时读取，等它把对话记录读完。 */
  const readTranscript = async (): Promise<void> => {
    const before = reads.started;
    // 上一次读取还没完时这一次会被跳过，所以没读起来就再来一次。
    await vi.waitFor(async () => {
      await board.pollMachinesOnce();
      expect(reads.started).toBeGreaterThan(before);
    });
    await vi.waitFor(() => { expect(reads.inFlight).toBe(0); });
  };
  await readTranscript();
  return {
    report, readTranscript,
    status: () => currentAgent().status,
    user: (content: string) => { write({ type: "user", message: { role: "user", content } }); },
    reply: (text: string) => { write({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }); },
    toolResult: (bytes: number) => {
      write({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "x".repeat(bytes) }] },
      });
    },
    midTurnNotification: () => {
      write({
        type: "attachment",
        attachment: {
          type: "queued_command", commandMode: "task-notification",
          origin: { kind: "task-notification" }, prompt: NOTIFICATION,
        },
      });
    },
  };
}

describe("有人问过，答完挂着后台等候停下：标新回复", () => {
  it.each([200, 20_000, 120_000])("回答前先读了 %i 字节的文件", async (bytes) => {
    const ai = await startLiaison();
    ai.user("进度怎么样？");
    await ai.report("working", {});
    ai.toolResult(bytes);
    ai.reply("看完了，进展顺利。");
    await ai.report("done", { wait: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });

  it("答到一半插进一条后台命令跑完的通知", async () => {
    const ai = await startLiaison();
    ai.user("进度怎么样？");
    await ai.report("working", {});
    ai.midTurnNotification();
    ai.reply("进展顺利。");
    await ai.report("done", { wait: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });

  it("新开的 AI 起初还没有对话记录，人问第一句", async () => {
    let mode: LocateMode = "empty";
    const ai = await startLiaison(() => mode);
    mode = "located";
    ai.user("第一问");
    await ai.report("working", {});
    ai.reply("第一答");
    await ai.report("done", { wait: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });

  it.each(["located", "fail"] as const)("问第一句时对话记录 %s，恢复后读完第二轮，人再问第三句", async (first) => {
    let mode: LocateMode = first;
    const ai = await startLiaison(() => mode);
    ai.user("第一问");
    await ai.report("working", {});
    ai.reply("第一答");
    await ai.report("done", { wait1: WAIT_REC });
    mode = "located";
    await ai.readTranscript();

    ai.user("第二问");
    await ai.report("working", { wait1: WAIT_REC });
    ai.reply("第二答");
    await ai.report("done", { wait2: WAIT_REC });
    await ai.readTranscript();

    ai.user("第三问");
    await ai.report("working", { wait2: WAIT_REC });
    ai.reply("第三答");
    await ai.report("done", { wait3: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });
});

describe("没有人问过：不标新回复", () => {
  it("别的 AI 经终端发来的话（带 <hc from> 外壳）起头，读完对话记录仍是处理中", async () => {
    const ai = await startLiaison();
    ai.user('<hc from="t3 lead">请跑回归测试</hc>');
    await ai.report("working", {});
    ai.reply("在跑");
    await ai.report("done", { wait: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it("上一轮是人问的、答完才读到那句问话，这一轮停下时通知还没读到", async () => {
    const ai = await startLiaison();
    await ai.report("working", {});
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();

    ai.user("进度怎么样？");
    await ai.report("working", { wait1: WAIT_REC });
    ai.reply("进展顺利。");
    await ai.report("done", { wait1: WAIT_REC });
    expect(ai.status()).toBe("new_reply");
    await ai.readTranscript();

    ai.user(NOTIFICATION);
    await ai.report("working", {});
    expect(ai.status()).toBe("working");
    ai.reply("收到，继续等。");
    await ai.report("done", { wait2: WAIT_REC });
    expect(ai.status()).toBe("working");
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it("后台叫醒的一轮很长、停下以后人才发新话，还没开始答：不许把上一轮当成答完", async () => {
    const ai = await startLiaison();
    ai.user(NOTIFICATION);
    await ai.report("working", {});
    ai.toolResult(20_000);
    ai.reply("收到，继续等。");
    await ai.report("done", { wait: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");

    ai.user("进度怎么样？");
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });
});
