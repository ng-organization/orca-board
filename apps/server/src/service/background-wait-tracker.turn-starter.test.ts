import { appendFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NOTIFICATION,
  WAIT_REC,
  runTurnStarterCleanups,
  startBoardWithTranscript,
  startLiaison,
  type FileSliceReaderPort,
  type Liaison,
  type LocateMode,
  type TranscriptBoardOptions,
} from "./background-wait-turn-starter-test-fixture.ts";

afterEach(runTurnStarterCleanups);

const COMPACT_CMD = "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>";
const COMPACT_STDOUT = "<local-command-stdout>Compacted</local-command-stdout>";
const SKILL_WITH_ARGS = "<command-message>grilling</command-message>\n<command-name>/grilling</command-name>\n<command-args>这个方案行不行</command-args>";
const SKILL_NO_ARGS = "<command-message>askuserquestion</command-message>\n<command-name>/askuserquestion</command-name>";

async function startWaitingLiaison(options?: TranscriptBoardOptions): Promise<Liaison> {
  const ai = await startLiaison(() => "located", options);
  await ai.report("working", {});
  ai.user(NOTIFICATION);
  ai.reply("继续等。");
  await ai.report("done", { wait0: WAIT_REC });
  await ai.readTranscript();
  expect(ai.status()).toBe("working");
  return ai;
}

async function wakeByBackground(ai: Liaison, nextWaitId = "wait9"): Promise<void> {
  ai.user(NOTIFICATION);
  await ai.report("working", {});
  expect(ai.status()).toBe("working");
  ai.reply("收到，继续等。");
  await ai.report("done", { [nextWaitId]: WAIT_REC });
  await ai.readTranscript();
  await ai.readTranscript();
}

describe("没有人问过：保持处理中", () => {
  it("首次停下即使看到人发话仍从严算在等", async () => {
    const ai = await startLiaison();
    ai.user("第一问");
    await ai.readTranscript();
    await ai.report("done", { wait0: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it("之前打过 /compact 三种痕迹，随后后台叫醒", async () => {
    const ai = await startWaitingLiaison();
    await ai.report("working", { wait0: WAIT_REC });
    ai.write({ type: "user", message: { role: "user", content: COMPACT_CMD } });
    ai.write({ type: "user", isCompactSummary: true, message: { role: "user", content: "摘要" } });
    ai.write({ type: "system", subtype: "compact_boundary", content: "Conversation compacted" });
    ai.user(COMPACT_STDOUT);
    await ai.report("done", { wait0: WAIT_REC });
    await ai.readTranscript();
    await wakeByBackground(ai);
    expect(ai.status()).toBe("working");
  });

  it("之前那一轮被按 Esc 打断，随后后台叫醒", async () => {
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

  it("开头是派工开场白，这一轮只说一句在跑", async () => {
    const ai = await startWaitingLiaison();
    ai.user("[orca-board:role] worker.simple demo\n跑一遍测试");
    await ai.report("working", {});
    ai.reply("在跑");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it("别的 AI 经终端发来的话（带 <hc from> 外壳）起头", async () => {
    const ai = await startWaitingLiaison();
    ai.user('<hc from="t3 lead">请跑回归测试</hc>');
    await ai.report("working", {});
    ai.reply("在跑");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it.each([
    ["普通文字", "内部自动检查"],
    ["纯图片", [{ type: "image", source: {} }]],
    ["斜杠命令", SKILL_NO_ARGS],
  ] as const)("非 human 的 origin.kind（%s）不算人发话", async (...[, content]) => {
    const ai = await startWaitingLiaison();
    ai.write({ type: "user", origin: { kind: "internal" }, message: { role: "user", content } });
    await ai.report("working", {});
    ai.reply("已核对，继续等。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it("/compact 命令记录带 origin.kind 为 human 时按自身记录跳过", async () => {
    const ai = await startWaitingLiaison();
    await ai.report("working", {});
    ai.write({ type: "user", origin: { kind: "human" }, message: { role: "user", content: COMPACT_CMD } });
    ai.write({ type: "user", isCompactSummary: true, origin: { kind: "human" }, message: { role: "user", content: "摘要" } });
    ai.write({ type: "system", subtype: "compact_boundary", origin: { kind: "human" }, content: "Conversation compacted" });
    ai.user(COMPACT_STDOUT);
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it("无 origin 的斜杠命令不算人发话", async () => {
    const ai = await startWaitingLiaison();
    ai.user("<command-name>/status</command-name>");
    await ai.report("working", {});
    ai.reply("状态正常。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it.each(["empty", "fail"] as const)("对话定位不到或读取失败（%s）：保持从严 working", async (mode) => {
    const { board, herdr, clock, currentAgent } = await startBoardWithTranscript(() => mode);
    expect(currentAgent().status).toBe("idle");
    clock.ms += 1_000;
    await herdr.emit("status", "t1", { status: { state: "working", app: "claude-code" }, reported: true, status_ms: clock.ms });
    clock.ms += 1_000;
    await herdr.emit("status", "t1", {
      status: { state: "done", app: "claude-code" },
      records: { wait1: WAIT_REC },
      reported: true,
      status_ms: clock.ms,
    });
    await board.pollMachinesOnce();
    expect(currentAgent().status).toBe("working");
  });

  it("远端 AI 维持主干现状：人发话答完挂后台等候仍写处理中", async () => {
    const ai = await startLiaison(() => "located", { remote: true });
    ai.user("远程进度怎么样？");
    await ai.report("working", {});
    ai.reply("进展顺利。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await ai.readTranscript();
    expect(ai.reads.tailReads).toBeGreaterThan(0);
    expect(ai.status()).toBe("working");
  });
});

describe("有人问过：标新回复", () => {
  it.each([200, 20_000, 120_000])("回答前先读了 %i 字节的文件", async (bytes) => {
    const ai = await startWaitingLiaison();
    ai.user("进度怎么样？");
    await ai.report("working", {});
    ai.toolResult(bytes);
    ai.reply("看完了，进展顺利。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); }, { timeout: 200, interval: 2 });
  });

  it("后台叫醒之后人经排队附件插话", async () => {
    const ai = await startWaitingLiaison();
    ai.user(NOTIFICATION);
    await ai.report("working", {});
    await ai.readTranscript();
    ai.write({
      type: "attachment",
      attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt: "进度怎么样？" },
    });
    ai.reply("进展顺利。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });

  it.each([
    ["带参数", SKILL_WITH_ARGS],
    ["不带参数", SKILL_NO_ARGS],
  ] as const)("人用技能命令发问（%s）", async (...[, content]) => {
    const ai = await startWaitingLiaison();
    ai.write({ type: "user", origin: { kind: "human" }, message: { role: "user", content } });
    ai.write({
      type: "user",
      isMeta: true,
      message: { role: "user", content: [{ type: "text", text: "Base directory for this skill: /srv/skills/demo" }] },
    });
    await ai.report("working", {});
    ai.reply("行，理由如下。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); }, { timeout: 200, interval: 2 });
  });

  it("无 origin 的纯图片老记录照现有规则算人发话", async () => {
    const ai = await startWaitingLiaison();
    ai.user([{ type: "image", source: {} }]);
    await ai.report("working", {});
    ai.reply("看到了。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); }, { timeout: 200, interval: 2 });
  });

  it("人发话后夹着 /compact 三种痕迹，跳过继续往前找仍认出人话", async () => {
    const ai = await startWaitingLiaison();
    ai.user("方案行不行？");
    await ai.report("working", {});
    ai.write({ type: "user", origin: { kind: "human" }, message: { role: "user", content: COMPACT_CMD } });
    ai.write({ type: "user", isCompactSummary: true, message: { role: "user", content: "摘要" } });
    ai.write({ type: "system", subtype: "compact_boundary", content: "Conversation compacted" });
    ai.user(COMPACT_STDOUT);
    ai.reply("可行。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); }, { timeout: 200, interval: 2 });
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
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); }, { timeout: 200, interval: 2 });
  });

  it("问第一句时对话记录读不到，答完停下以后才读到这一问", async () => {
    let mode: LocateMode = "fail";
    const ai = await startLiaison(() => mode);
    ai.user("第一问");
    await ai.report("working", {});
    ai.reply("第一答");
    await ai.report("done", { wait1: WAIT_REC });
    mode = "located";
    await ai.readTranscript();
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });

  it("人停着时发话，AI 开工前这句话已经落盘读到过", async () => {
    const ai = await startWaitingLiaison();
    ai.user("进度怎么样？");
    await ai.readTranscript();
    await ai.report("working", { wait0: WAIT_REC });
    ai.reply("进展顺利。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); }, { timeout: 200, interval: 2 });
  });
});

describe("本机认不出收口与缓存复用", () => {
  it("对话记录里只有压缩摘要和回复、挂着等候停下：收口后改标题不再反复重读", async () => {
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

  it("末尾 2MB 全是工具输出与回复且无起头记录：收口不重读，文件变大写入人话后重新判定", async () => {
    const ai = await startWaitingLiaison();
    await ai.report("working", {});
    for (let i = 0; i < 6; i += 1) ai.toolResult(400_000);
    ai.reply("仍在等。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");

    const settledReads = ai.reads.started;
    for (let idx = 1; idx <= 3; idx += 1) {
      await ai.herdr.emit("title", "t1", { title: `U-${String(idx)}` });
    }
    await vi.waitFor(() => {
      expect(ai.currentAgent().activity).toBe("U-3");
      expect(ai.reads.inFlight).toBe(0);
    });
    expect(ai.reads.started).toBe(settledReads);

    ai.user("现在呢？");
    await ai.report("working", {});
    ai.reply("好了。");
    await ai.report("done", { wait2: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });
  });

  it("文件大小和修改时间没变时复用上次结果，不重复读取文件内容", async () => {
    const ai = await startWaitingLiaison();
    const beforeTailReads = ai.reads.tailReads;
    await ai.readTranscript();
    await ai.readTranscript();
    expect(ai.reads.tailReads).toBe(beforeTailReads);
  });
});

interface SampleRecord {
  readonly record: Readonly<Record<string, unknown>>;
  readonly starter: "human" | "background" | null;
}

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function optionalHumanOrigin(rng: () => number): { readonly origin?: { readonly kind: "human" } } {
  return rng() < 0.5 ? { origin: { kind: "human" } } : {};
}

function makeHumanSample(rng: () => number, seq: number): SampleRecord {
  const kind = rng();
  if (kind < 0.4) {
    return {
      starter: "human",
      record: { type: "user", ...optionalHumanOrigin(rng), message: { role: "user", content: `人话-${String(seq)}` } },
    };
  }
  if (kind < 0.6) {
    return {
      starter: "human",
      record: { type: "user", ...optionalHumanOrigin(rng), message: { role: "user", content: [{ type: "image", source: {} }] } },
    };
  }
  if (kind < 0.85) {
    return {
      starter: "human",
      record: { type: "user", origin: { kind: "human" }, message: { role: "user", content: rng() < 0.5 ? SKILL_WITH_ARGS : SKILL_NO_ARGS } },
    };
  }
  return {
    starter: "human",
    record: {
      type: "attachment",
      attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt: `插话-${String(seq)}` },
    },
  };
}

function makeBackgroundSample(rng: () => number): SampleRecord {
  if (rng() < 0.5) {
    return { starter: "background", record: { type: "user", message: { role: "user", content: NOTIFICATION } } };
  }
  return {
    starter: "background",
    record: {
      type: "attachment",
      attachment: { type: "queued_command", commandMode: "task-notification", origin: { kind: "task-notification" }, prompt: NOTIFICATION },
    },
  };
}

function makeCompactSample(rng: () => number): SampleRecord {
  const origin = optionalHumanOrigin(rng);
  const kind = rng();
  if (kind < 0.34) {
    return { starter: null, record: { type: "user", ...origin, message: { role: "user", content: COMPACT_CMD } } };
  }
  if (kind < 0.67) {
    return { starter: null, record: { type: "user", isCompactSummary: true, ...origin, message: { role: "user", content: "摘要" } } };
  }
  return { starter: null, record: { type: "system", subtype: "compact_boundary", ...origin, content: "Conversation compacted" } };
}

function makeIgnoredNoiseSample(rng: () => number, seq: number): SampleRecord {
  const sub = rng();
  if (sub < 0.25) return { starter: null, record: { type: "user", message: { role: "user", content: COMPACT_STDOUT } } };
  if (sub < 0.5) return { starter: null, record: { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } } };
  if (sub < 0.65) return { starter: null, record: { type: "user", isSidechain: true, message: { role: "user", content: "sidechain" } } };
  if (sub < 0.85) {
    const lengths = [80, 2_000, 18_000, 55_000];
    const size = lengths[Math.floor(rng() * lengths.length)] ?? 80;
    return {
      starter: null,
      record: { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t-${String(seq)}`, content: "x".repeat(size) }] } },
    };
  }
  return { starter: null, record: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `答-${String(seq)}` }] } } };
}

function pickRecord(rng: () => number, seq: number): SampleRecord {
  const bucket = rng();
  if (bucket < 0.40) return makeHumanSample(rng, seq);
  if (bucket < 0.56) return makeBackgroundSample(rng);
  if (bucket < 0.72) return makeCompactSample(rng);
  return makeIgnoredNoiseSample(rng, seq);
}

describe("随机属性测试：倒扫起头与从头顺扫一致", () => {
  it("固定种子随机拼装人话、斜杠命令、/compact 三种痕迹、后台通知与长短工具输出", async () => {
    const rng = createRng(204901);
    let humanCount = 0;
    let backgroundCount = 0;
    let seq = 0;

    for (let trial = 0; trial < 20; trial += 1) {
      const seedRecords: SampleRecord[] = [
        { starter: "background", record: { type: "user", message: { role: "user", content: NOTIFICATION } } },
        { starter: null, record: { type: "assistant", message: { role: "assistant", content: "初始等候" } } },
      ];
      const baseMs = Date.parse("2026-12-26T00:00:00.000Z");
      const ai = await startLiaison(() => "located", {
        initialRecords: seedRecords.map((item, idx) => ({
          timestamp: new Date(baseMs + idx * 100).toISOString(),
          ...item.record,
        })),
      });
      await ai.report("working", {});
      await ai.report("done", { wait0: WAIT_REC });
      await ai.readTranscript();

      let expected: "human" | "background" = "background";
      const recordCount = 3 + Math.floor(rng() * 14);
      const added: SampleRecord[] = [];
      for (let i = 0; i < recordCount; i += 1) {
        seq += 1;
        const sample = pickRecord(rng, seq);
        added.push(sample);
        if (sample.starter !== null) expected = sample.starter;
      }

      await ai.report("working", {});
      for (const sample of added) ai.write(sample.record);
      await ai.report("done", { wait1: WAIT_REC });
      await ai.readTranscript();
      await ai.readTranscript();

      if (expected === "human") humanCount += 1;
      else backgroundCount += 1;

      const expectedStatus = expected === "human" ? "new_reply" : "working";
      expect(ai.status(), `trial ${String(trial)} expected ${expected}`).toBe(expectedStatus);
      await runTurnStarterCleanups();
    }

    expect(humanCount).toBeGreaterThan(0);
    expect(backgroundCount).toBeGreaterThan(0);
  });
});

interface Gate {
  readonly promise: Promise<void>;
  readonly release: () => void;
}

function createGate(): Gate {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function createStatHoldController(): {
  readonly armNextStatHold: () => Gate;
  readonly wrapReader: (base: FileSliceReaderPort) => FileSliceReaderPort;
} {
  let pendingGate: Gate | null = null;
  return {
    armNextStatHold: (): Gate => {
      const gate = createGate();
      pendingGate = gate;
      return gate;
    },
    wrapReader: (base: FileSliceReaderPort): FileSliceReaderPort => ({
      statFile: async (filePath) => {
        const res = await base.statFile(filePath);
        const gate = pendingGate;
        if (gate !== null) {
          pendingGate = null;
          await gate.promise;
        }
        return res;
      },
      readRange: (filePath, offsetBytes, maxBytes) => base.readRange(filePath, offsetBytes, maxBytes),
      readTail: (filePath, maxBytes) => base.readTail(filePath, maxBytes),
    }),
  };
}

describe("边界回归：外壳解析、异步旧读隔离、同次停下重判与分块一致性", () => {
  it("<hc from> 外壳正文含 <hc>、<hc from> 与大量未闭合 <hc 片段时，仍按非人发话保持处理中", async () => {
    const ai = await startWaitingLiaison();
    const adversarial = `<hc from="t3 lead">核查 <hc>、<hc from>、<hc from="x 与 ${'<hc a="'.repeat(4_000)} 的边界</hc>`;
    ai.write({ type: "user", origin: { kind: "human" }, message: { role: "user", content: adversarial } });
    await ai.report("working", {});
    ai.reply("已核查。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it("<hc from> 外壳包裹派工开场白且正文含未配对 <hc from=\"x\"> 时，仍按非人发话保持处理中", async () => {
    const ai = await startWaitingLiaison();
    const rolePrompt = '<hc from="t3 lead">\n[orca-board:role] verifier demo\n检查 <hc from="x"> 与 <hc from> 边界</hc>';
    ai.write({ type: "user", origin: { kind: "human" }, message: { role: "user", content: rolePrompt } });
    await ai.report("working", {});
    ai.reply("在跑");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it("/compact 排队命令附件带非 human 的 origin.kind 时照样跳过，继续往前认出人发话", async () => {
    const ai = await startWaitingLiaison();
    ai.user("方案行不行？");
    await ai.report("working", {});
    ai.write({
      type: "attachment",
      attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "internal" }, prompt: COMPACT_CMD },
    });
    ai.reply("可行。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); }, { timeout: 200, interval: 2 });
  });

  it("停下前发起的旧异步读取在停下后才返回：既不误放行后台叫醒，也不误作废人发话停下", async () => {
    const controller = createStatHoldController();
    const ai = await startWaitingLiaison({ wrapReader: controller.wrapReader });

    ai.user("第一轮人问");
    await ai.report("working", {});
    ai.reply("第一轮答完");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); });

    await ai.report("working", {});
    const staleHumanGate = controller.armNextStatHold();
    const staleHumanPoll = ai.pollOnce();
    await vi.waitFor(() => { expect(ai.reads.inFlight).toBe(1); }, { interval: 2 });

    ai.user(NOTIFICATION);
    ai.reply("后台叫醒继续等");
    await ai.report("done", { wait2: WAIT_REC });
    staleHumanGate.release();
    await staleHumanPoll;
    await vi.waitFor(() => { expect(ai.reads.inFlight).toBe(0); }, { interval: 2 });
    expect(ai.status()).toBe("working");
    await ai.readTranscript();
    expect(ai.status()).toBe("working");

    await ai.report("working", {});
    const staleBgGate = controller.armNextStatHold();
    const staleBgPoll = ai.pollOnce();
    await vi.waitFor(() => { expect(ai.reads.inFlight).toBe(1); }, { interval: 2 });

    ai.user("第二轮人问");
    ai.reply("第二轮答完");
    await ai.report("done", { wait3: WAIT_REC });
    staleBgGate.release();
    await staleBgPoll;
    await vi.waitFor(() => { expect(ai.reads.inFlight).toBe(0); }, { interval: 2 });

    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); }, { timeout: 200, interval: 2 });
  });

  it("认不出收口后再次轮询不重读文件内容，同一次停下内文件变大落盘人话后重新判定为新回复", async () => {
    const ai = await startWaitingLiaison();
    await ai.report("working", {});
    for (let i = 0; i < 6; i += 1) ai.toolResult(400_000);
    ai.reply("先停下等落盘。");
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");

    const tailReadsAfterSettle = ai.reads.tailReads;
    const rangeReadsAfterSettle = ai.reads.rangeReads;
    expect(rangeReadsAfterSettle).toBeGreaterThan(0);
    await ai.readTranscript();
    expect(ai.reads.tailReads).toBe(tailReadsAfterSettle);
    expect(ai.reads.rangeReads).toBe(rangeReadsAfterSettle);
    expect(ai.status()).toBe("working");

    ai.user("同次停下迟到落盘的人话");
    ai.reply("同次停下迟到落盘的回答");
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); }, { timeout: 200, interval: 2 });

    await ai.report("working", {});
    ai.user(NOTIFICATION);
    ai.reply("切回后台等候");
    await ai.report("done", { wait2: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");

    ai.user("停着时新发但尚未开工的话");
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
  });

  it("分块倒扫中途 inode 变化或并发截断时不拼接跨文件字节、不缓存脏结果，恢复后跨块 UTF-8 与无尾换行正常放行", async () => {
    let mode: "normal" | "wrong_inode" | "truncated" = "normal";
    const wrapReader = (base: FileSliceReaderPort): FileSliceReaderPort => ({
      statFile: (filePath) => base.statFile(filePath),
      readTail: (filePath, maxBytes) => base.readTail(filePath, maxBytes),
      readRange: async (filePath, offsetBytes, maxBytes) => {
        const res = await base.readRange(filePath, offsetBytes, maxBytes);
        if (mode === "wrong_inode") {
          const forged = Buffer.alloc(res.bytes.length, 0x0a);
          Buffer.from('{"type":"user","message":{"role":"user","content":"别的 inode 里的人话"}}\n').copy(forged, 0);
          return { ...res, inode: `${res.inode}-replaced`, bytes: forged };
        }
        if (mode === "truncated") {
          return { ...res, bytes: res.bytes.subarray(0, Math.min(8, res.bytes.length)) };
        }
        return res;
      },
    });
    const ai = await startWaitingLiaison({ wrapReader });

    await ai.report("working", {});
    ai.toolResult(24_000);
    ai.reply("后台轮次回复");
    mode = "wrong_inode";
    await ai.report("done", { wait1: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");
    mode = "normal";
    await ai.readTranscript();
    expect(ai.status()).toBe("working");

    await ai.report("working", {});
    ai.clock.ms += 100;
    const assistantNoNewline = JSON.stringify({
      type: "assistant",
      timestamp: new Date(ai.clock.ms + 50).toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "无尾换行回复" }] },
    });
    const assistantBytes = Buffer.byteLength(assistantNoNewline, "utf8");
    const fillerCount = 16_384 - assistantBytes - 6;
    const splitEmojiHumanLine =
      `{"type":"user","message":{"role":"user","content":"跨块中文🐳${"x".repeat(fillerCount)}"}}\n` +
      assistantNoNewline;
    appendFileSync(ai.filePath, splitEmojiHumanLine, "utf8");

    mode = "truncated";
    await ai.report("done", { wait2: WAIT_REC });
    await ai.readTranscript();
    expect(ai.status()).toBe("working");

    mode = "normal";
    await ai.readTranscript();
    await vi.waitFor(() => { expect(ai.status()).toBe("new_reply"); }, { timeout: 200, interval: 2 });
  });
});
