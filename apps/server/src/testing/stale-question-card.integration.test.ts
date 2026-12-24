import { describe, expect, it, vi } from "vitest";
import { withObservedBoard, type ObservedBoard } from "../board-observed-question-keys-test-fixture.ts";
import {
  HandStartedClaude, answerAs, askCall, bashCall, holdNextScreenRead, pullAllCards, pullCard, pullUntil, reportByHook, type ClaudeCall, type ShownCard,
} from "./stale-question-card-test-fixture.ts";

// 看板上的卡是哪一次提问，后台按键前要认得出来：不是同一次就一个键都不按，是同一次就照样答得上。
// 真后台、真接口、假终端真按键，不开浏览器。看板怎么换卡、写什么字在同名的 e2e 里。跟工人的约定写在夹具文件头。

const ALLOW = { kind: "approval", decision: "allow" } as const;
const DENY = { kind: "approval", decision: "deny" } as const;
const YES = { index: 0, label: "Yes", freeText: false };
const BUILD = bashCall("toolu_build", "pnpm run build", "构建整个工作区（含看板前端）");
const DEPLOY = bashCall("toolu_deploy", "pnpm run deploy", "**发布到线上。**会推到生产环境并通知所有用户");
const DEPLOY_AGAIN = bashCall("toolu_deploy_again", "pnpm run deploy", "**发布到线上。**会推到生产环境并通知所有用户");

const newClaude = (first: ClaudeCall, recorded = true): HandStartedClaude =>
  new HandStartedClaude({ address: "t2", name: "claude-release", pid: 150_911, recorded }, first);
const cardShowsCommand = (card: ShownCard | null | undefined, command: string): boolean =>
  (card?.approval?.command ?? "").includes(command) || (card?.approval?.inputPreview ?? "").includes(command);
const asks = (command: string) => (card: ShownCard): boolean => cardShowsCommand(card, command);

/** 交答案，回：接口收没收、终端收到的键、终端里选中了什么。 */
async function submit(board: ObservedBoard, ai: HandStartedClaude, card: ShownCard, answer: unknown) {
  const mark = board.core.calls().length;
  const reply = await answerAs(board, card, answer);
  return { accepted: reply.status < 300, refused: reply.status >= 400 && reply.status < 500, keys: ai.keysSince(board, mark).keyCalls, taken: board.core.outcome(ai.spec.address) };
}

const REFUSED = { accepted: false, refused: true, keys: [], taken: null };

describe("第 1 条：题已经换了", () => {
  it.each([{ label: "允许", answer: ALLOW }, { label: "拒绝", answer: DENY }])("别的看板已经拉到 deploy，拿着 build 的旧卡点「$label」：一个键都不按；拿新卡点才按", async ({ answer }) => {
    const ai = newClaude(BUILD);
    await withObservedBoard([ai.spec], "", async (board) => {
      const old = await pullUntil(board, ai.agentId, asks("pnpm run build"));
      ai.moveOn(board, DEPLOY);
      await ai.stopNoticed(board);
      const fresh = await pullUntil(board, ai.agentId, asks("pnpm run deploy"));
      expect(await submit(board, ai, old, answer), "旧卡").toEqual(REFUSED);
      expect(await submit(board, ai, fresh, ALLOW), "新卡").toMatchObject({ accepted: true, taken: YES });
    });
  });

  it("只带题号、不带看到的是哪道题（以前的看板就这样交）：一个键都不按", async () => {
    const ai = newClaude(BUILD);
    await withObservedBoard([ai.spec], "", async (board) => {
      await pullUntil(board, ai.agentId);
      expect(await submit(board, ai, { id: "q:obs_m1_t2", agentId: ai.agentId, kind: "approval", answerableOnBoard: true }, ALLOW)).toEqual(REFUSED);
    });
  });
});

describe("第 3 条：同一条命令先后问了两次，第一张卡答不到第二次上", () => {
  it.each([
    { label: "别的看板已经拉到第二次", silent: false, pulledAgain: true },
    { label: "别的看板已经拉到第二次，停下的时间没变，只有记录里的编号不同", silent: true, pulledAgain: true },
    { label: "还没有看板拉过第二次，后台手里也是第一次那张", silent: false, pulledAgain: false },
    { label: "还没有看板拉过第二次，停下的时间也没变", silent: true, pulledAgain: false },
  ])("$label：旧卡一个键都不按，新拉的卡答得上", async ({ silent, pulledAgain }) => {
    const ai = newClaude(DEPLOY);
    await withObservedBoard([ai.spec], "", async (board) => {
      const first = await pullUntil(board, ai.agentId);
      ai.moveOn(board, DEPLOY_AGAIN, { silent });
      await ai.stopNoticed(board);
      if (pulledAgain) await pullUntil(board, ai.agentId, (card) => silent || card["askedAt"] !== first["askedAt"]);
      expect(await submit(board, ai, first, ALLOW), "第一次的卡").toEqual(REFUSED);
      expect(await submit(board, ai, await pullUntil(board, ai.agentId), ALLOW), "第二次的卡").toMatchObject({ accepted: true, taken: YES });
    });
  });
});

describe("第 4 条：题没变，旧卡照样答得上", () => {
  it("（守现状）中间几块看板反复拉题，旁边另一个 AI 还换了一道题：最早拿到的那张卡照样批得下去", async () => {
    const ai = newClaude(BUILD);
    const neighbour = new HandStartedClaude({ address: "t3", name: "claude-neighbour", pid: 150_912 }, BUILD);
    await withObservedBoard([ai.spec, neighbour.spec], "", async (board) => {
      const old = await pullUntil(board, ai.agentId);
      neighbour.moveOn(board, DEPLOY);
      await pullUntil(board, neighbour.agentId, asks("pnpm run deploy"));
      await Promise.all([pullCard(board, ai.agentId), pullCard(board, ai.agentId)]);
      await pullCard(board, ai.agentId);
      expect(await submit(board, ai, old, ALLOW)).toMatchObject({ accepted: true, taken: YES });
      expect(board.core.outcome("t3"), "没按到旁边那个 AI").toBeNull();
    });
  });

  it("停下时记录还没写就能从画面认出可点；记录写进来以后还是这一张、不多出一张，点了批得下去", async () => {
    const ai = newClaude(BUILD, false);
    await withObservedBoard([ai.spec], "", async (board) => {
      const early = await pullUntil(board, ai.agentId, asks("pnpm run build"));
      expect(early.answerableOnBoard, "记录没写时就能点").toBe(true);
      ai.writeRecord(board);
      const listed = (await pullAllCards(board)).filter((card) => card.agentId === ai.agentId);
      expect(listed, "记录写进来以后不多出一张").toHaveLength(1);
      expect(listed[0], "记录写进来以后还是这一张").toMatchObject({ id: early.id, answerableOnBoard: true });
      expect(cardShowsCommand(listed[0], "pnpm run build")).toBe(true);
      expect(await submit(board, ai, early, ALLOW)).toMatchObject({ accepted: true, taken: YES });
    });
  });
});

describe("第 6 条：两次读全部的题赶在一起", () => {
  // 第一次卡在读另一个 AI 的屏幕；那个 AI 接着干活去了，第二次不用读它，就先回来了。
  it("先开始的那次后回来，不许把新题盖掉：build 的旧卡不按键，deploy 的新卡照样批得下去", async () => {
    const ai = newClaude(BUILD);
    const slow = new HandStartedClaude({ address: "t3", name: "claude-slow", pid: 150_913, recorded: false }, BUILD);
    await withObservedBoard([ai.spec, slow.spec], "", async (board) => {
      const old = await pullUntil(board, ai.agentId, asks("pnpm run build"));
      const held = holdNextScreenRead(board, [ai, slow], slow);
      const early = pullCard(board, ai.agentId);
      await vi.waitFor(() => { if (!held.waiting()) throw new Error("the early pull has not reached the slow AI yet"); }, { timeout: 3_000, interval: 20 });
      ai.moveOn(board, DEPLOY);
      slow.backToWork(board);
      await ai.stopNoticed(board);
      await slow.workNoticed(board);
      const fresh = await pullUntil(board, ai.agentId, asks("pnpm run deploy"));
      held.release();
      expect(cardShowsCommand(await early, "pnpm run build"), "前提：先开始的那次读到的是旧题").toBe(true);
      expect(await submit(board, ai, old, ALLOW), "旧卡").toEqual(REFUSED);
      expect(await submit(board, ai, fresh, ALLOW), "新卡").toMatchObject({ accepted: true, taken: YES });
    });
  });
});

describe("钩子报上来的题不受影响", () => {
  it("（守现状）批准题：看板反复拉题以后照样批得下去，钩子等到「允许」，终端一个键没收到", async () => {
    const ai = newClaude(BUILD);
    await withObservedBoard([ai.spec], "", async (board) => {
      await pullUntil(board, ai.agentId);
      const hook = await reportByHook(board, ai.agentId, {
        source: "hook", kind: "approval", approval: { toolName: "Bash", summary: "构建", command: "pnpm run build", inputPreview: null, suggestions: [] },
      });
      const card = await pullUntil(board, ai.agentId, (shown) => shown["source"] === "hook");
      await pullCard(board, ai.agentId);
      expect(await submit(board, ai, card, ALLOW)).toEqual({ accepted: true, refused: false, keys: [], taken: null });
      expect(await hook.outcome()).toMatchObject({ status: "answered", answer: { kind: "approval", decision: "allow" } });
    });
  });
});

// 选择题、自由回答排在 #1402 后面做完，单独一组，不挡前面的批准卡。
const QUESTION = "可以继续吗？";
const GO = "继续";
const choice = (toolUseId: string, header: string, going: string) => askCall(toolUseId, {
  intro: "下一步要你点头。", header, question: QUESTION, options: [{ label: "先停下", description: "什么都不做" }, { label: GO, description: going }],
});
const CLEAN = choice("toolu_clean", "清理缓存", "只清本机的构建缓存");
const CLEAN_AGAIN = choice("toolu_clean_again", "清理缓存", "只清本机的构建缓存");
const PUBLISH = choice("toolu_publish", "发布上线", "**直接推到生产环境。**所有用户马上看到");
const PICK_GO = { kind: "ask_user", answers: [{ question: QUESTION, selectedLabels: [GO] }] } as const;
const TYPED = { kind: "ask_user", answers: [{ question: QUESTION, selectedLabels: [], freeText: "先发一半用户看看" }] } as const;
const GO_TAKEN = { index: 1, label: GO, freeText: false };
const about = (header: string) => (card: ShownCard): boolean => JSON.stringify(card["askUser"]).includes(header);

describe("第 5 条：选择题", () => {
  it("第 1 条·选择题：题面和选项字都一样、说的是另一件事，旧卡一个键都不按；新卡才按", async () => {
    const ai = newClaude(CLEAN);
    await withObservedBoard([ai.spec], "", async (board) => {
      const old = await pullUntil(board, ai.agentId, about("清理缓存"));
      ai.moveOn(board, PUBLISH);
      await ai.stopNoticed(board);
      const fresh = await pullUntil(board, ai.agentId, about("发布上线"));
      expect(await submit(board, ai, old, PICK_GO), "旧卡").toEqual(REFUSED);
      expect(await submit(board, ai, fresh, PICK_GO), "新卡").toMatchObject({ accepted: true, taken: GO_TAKEN });
    });
  });

  it("（守现状）第 4 条·选择题：反复拉过几遍，最早拿到的那张卡照样答得上", async () => {
    const ai = newClaude(CLEAN);
    await withObservedBoard([ai.spec], "", async (board) => {
      const old = await pullUntil(board, ai.agentId);
      await pullCard(board, ai.agentId);
      await Promise.all([pullCard(board, ai.agentId), pullCard(board, ai.agentId)]);
      expect(await submit(board, ai, old, PICK_GO)).toMatchObject({ accepted: true, taken: GO_TAKEN });
    });
  });

  it.each([{ label: "看板又拉过题", pulledAgain: true }, { label: "看板没再拉过题（守现状）", pulledAgain: false }])(
    "第 4 条·选择题：卡先从屏幕认出来，后来记录里只多出这一次、还没答，$label：算同一道，旧卡答得上", async ({ pulledAgain }) => {
      const ai = newClaude(CLEAN, false);
      await withObservedBoard([ai.spec], "", async (board) => {
        const old = await pullUntil(board, ai.agentId);
        ai.writeRecord(board);
        if (pulledAgain) await pullCard(board, ai.agentId);
        expect(await submit(board, ai, old, PICK_GO)).toMatchObject({ accepted: true, taken: GO_TAKEN });
      });
    },
  );

});

describe("第 5 条：选择题，一模一样的问了两次", () => {
  it.each([
    { label: "看板又拉过题（守现状）", pulledAgain: true, silent: false },
    { label: "看板没再拉过题（守现状）", pulledAgain: false, silent: false },
    { label: "看板又拉过题，停下的时间没变（守现状）", pulledAgain: true, silent: true },
    { label: "看板没再拉过题，停下的时间没变", pulledAgain: false, silent: true },
  ])("第 3 条·选择题：卡先从屏幕认出来，记录里那一次已经答完、又有一模一样的新一次，$label：旧卡一个键都不按", async ({ pulledAgain, silent }) => {
    const ai = newClaude(CLEAN, false);
    await withObservedBoard([ai.spec], "", async (board) => {
      const old = await pullUntil(board, ai.agentId);
      ai.moveOn(board, CLEAN_AGAIN, { silent });
      await ai.stopNoticed(board);
      if (pulledAgain) await pullCard(board, ai.agentId);
      expect(await submit(board, ai, old, PICK_GO)).toEqual(REFUSED);
    });
  });
});

describe("第 5 条：自由回答", () => {
  it("（守现状）自由回答：手动起的 AI 本来就不收（ADR 0017），旧卡、新卡交自由回答都一个键不按、不往终端粘字", async () => {
    const ai = newClaude(CLEAN);
    await withObservedBoard([ai.spec], "", async (board) => {
      const old = await pullUntil(board, ai.agentId, about("清理缓存"));
      ai.moveOn(board, PUBLISH);
      await ai.stopNoticed(board);
      const fresh = await pullUntil(board, ai.agentId, about("发布上线"));
      expect(await submit(board, ai, old, TYPED), "旧卡").toEqual(REFUSED);
      expect(await submit(board, ai, fresh, TYPED), "新卡").toEqual(REFUSED);
      expect(board.core.typedText(ai.spec.address)).toEqual([]);
    });
  });

  it("（守现状）自由回答：钩子报上来的题，看板反复拉过以后照常答得上，钩子等到原话", async () => {
    const ai = newClaude(CLEAN);
    await withObservedBoard([ai.spec], "", async (board) => {
      const hook = await reportByHook(board, ai.agentId, { source: "hook", kind: "ask_user", askUser: { items: [{ question: QUESTION, options: [{ label: GO }] }] } });
      const card = await pullUntil(board, ai.agentId, (shown) => shown["source"] === "hook");
      await pullCard(board, ai.agentId);
      expect(await submit(board, ai, card, TYPED)).toEqual({ accepted: true, refused: false, keys: [], taken: null });
      expect(await hook.outcome()).toMatchObject({ status: "answered", answer: { answersMap: { [QUESTION]: "先发一半用户看看" } } });
    });
  });
});

// 点的时候对话记录读不出来，就分不出是第几次问，退回去比停下的时间和屏幕上的字：都一样才按（认下来的缺口），缺一样就一个键不按。
describe("按下去那一刻对话记录读不出来", () => {
  it.each([
    { label: "批准", first: DEPLOY, again: DEPLOY_AGAIN, answer: ALLOW },
    { label: "选择题", first: CLEAN, again: CLEAN_AGAIN, answer: PICK_GO },
  ])("$label：停下的时间变了，屏幕上一模一样：不是同一次，一个键都不按", async ({ first, again, answer }) => {
    const ai = newClaude(first);
    await withObservedBoard([ai.spec], "", async (board) => {
      const old = await pullUntil(board, ai.agentId);
      await ai.loseRecord(board);
      ai.moveOn(board, again);
      await ai.stopNoticed(board);
      expect(await submit(board, ai, old, answer)).toEqual(REFUSED);
    });
  });

  it.each([
    { label: "批准", first: DEPLOY, answer: ALLOW, taken: YES },
    { label: "选择题", first: CLEAN, answer: PICK_GO, taken: GO_TAKEN },
  ])("（守现状）$label：停下的时间没变，屏幕上一模一样：照样答得上", async ({ first, answer, taken }) => {
    const ai = newClaude(first);
    await withObservedBoard([ai.spec], "", async (board) => {
      const card = await pullUntil(board, ai.agentId);
      await ai.loseRecord(board);
      expect(await submit(board, ai, card, answer)).toMatchObject({ accepted: true, taken });
    });
  });

  it.each([
    { label: "批准", first: DEPLOY, again: DEPLOY_AGAIN, answer: ALLOW, taken: YES },
    { label: "选择题", first: CLEAN, again: CLEAN_AGAIN, answer: PICK_GO, taken: GO_TAKEN },
  ])("（守现状）$label：停下的时间没变，但后台已经替人答过这一次，屏幕上又是一模一样的一道：一个键都不按", async ({ first, again, answer, taken }) => {
    const ai = newClaude(first);
    await withObservedBoard([ai.spec], "", async (board) => {
      const card = await pullUntil(board, ai.agentId);
      await ai.loseRecord(board);
      expect(await submit(board, ai, card, answer), "前提：第一次答得上").toMatchObject({ accepted: true, taken });
      ai.moveOn(board, again, { silent: true });
      expect(await submit(board, ai, card, answer), "同一张卡再点一次").toMatchObject({ accepted: false, refused: true, keys: [] });
    });
  });

  it("选择题：停下的时间没变，题面和选项字也一样，选项下面的说明变了：说的是另一件事，一个键都不按", async () => {
    const ai = newClaude(CLEAN);
    await withObservedBoard([ai.spec], "", async (board) => {
      const old = await pullUntil(board, ai.agentId, about("清理缓存"));
      await ai.loseRecord(board);
      ai.moveOn(board, PUBLISH, { silent: true });
      expect(await submit(board, ai, old, PICK_GO)).toEqual(REFUSED);
    });
  });
});
