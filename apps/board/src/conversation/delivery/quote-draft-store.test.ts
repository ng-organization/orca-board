import { expect, it, vi } from "vitest";
import type { ComposerQuote } from "../composer/composer-quote-format.ts";
import { QuoteDraftStore } from "./quote-draft-store.ts";

const AGENT_A = "m1:a1";
const AGENT_B = "m1:b2";
const Q1: ComposerQuote = { text: "第一句引用", fromCode: false };
const Q2: ComposerQuote = { text: "const x = 1;", fromCode: true };
const Q3: ComposerQuote = { text: "恢复用的引用", fromCode: false };

it("删掉一条会更新列表、递增序号、通知订阅者，删光后移除该键", () => {
  const store = new QuoteDraftStore();
  const listener = vi.fn();
  store.subscribe(listener);

  store.add(AGENT_A, Q1);
  store.add(AGENT_A, Q2);
  const seqAfterAdds = store.ownerMutationSeq();
  listener.mockClear();

  store.removeAt(AGENT_A, 0);
  expect(store.getSnapshot().get(AGENT_A)).toEqual([Q2]);
  expect(store.ownerMutationSeq()).toBe(seqAfterAdds + 1);
  expect(listener).toHaveBeenCalledTimes(1);

  store.removeAt(AGENT_A, 0);
  expect(store.hasQuotes(AGENT_A)).toBe(false);
  expect(store.getSnapshot().has(AGENT_A)).toBe(false);
  expect(store.exportForHandoff()).toEqual({});
  expect(store.ownerMutationSeq()).toBe(seqAfterAdds + 2);
  expect(listener).toHaveBeenCalledTimes(2);
});

it("恢复之前人已经动过手、已有引用或传入空列表时不许盖掉", () => {
  const store = new QuoteDraftStore();
  const listener = vi.fn();
  store.subscribe(listener);

  store.removeAt(AGENT_A, 0);
  listener.mockClear();
  store.restoreFromHandoff({ [AGENT_A]: [Q3], [AGENT_B]: [] });
  expect(store.getSnapshot().size).toBe(0);
  expect(listener).not.toHaveBeenCalled();

  const sourceList: ComposerQuote[] = [{ text: Q3.text, fromCode: Q3.fromCode }];
  store.restoreFromHandoff({ [AGENT_B]: sourceList });
  expect(store.getSnapshot().get(AGENT_B)).toEqual([Q3]);
  expect(listener).toHaveBeenCalledTimes(1);

  sourceList.push(Q1);
  expect(store.getSnapshot().get(AGENT_B)).toEqual([Q3]);

  store.restoreFromHandoff({ [AGENT_B]: [Q1] });
  expect(store.getSnapshot().get(AGENT_B)).toEqual([Q3]);
  expect(listener).toHaveBeenCalledTimes(1);
});

it("全部清空会清掉列表、重置序号并解除已动过手的标记，原本为空时不重复通知", () => {
  const store = new QuoteDraftStore();
  const listener = vi.fn();
  store.subscribe(listener);

  store.clearAll();
  expect(listener).not.toHaveBeenCalled();

  store.add(AGENT_A, Q1);
  store.removeAt(AGENT_A, 0);
  expect(store.ownerMutationSeq()).toBeGreaterThan(0);

  store.restoreFromHandoff({ [AGENT_A]: [Q3] });
  expect(store.hasQuotes(AGENT_A)).toBe(false);

  store.clearAll();
  expect(store.getSnapshot().size).toBe(0);
  expect(store.ownerMutationSeq()).toBe(0);
  expect(store.exportForHandoff()).toEqual({});

  store.restoreFromHandoff({ [AGENT_A]: [Q3] });
  expect(store.getSnapshot().get(AGENT_A)).toEqual([Q3]);
});

it("不变量：任何操作序列在全部清空后都回到初始空状态且可重新恢复", () => {
  const sequences: ReadonlyArray<() => QuoteDraftStore> = [
    () => {
      const s = new QuoteDraftStore();
      s.add(AGENT_A, Q1);
      return s;
    },
    () => {
      const s = new QuoteDraftStore();
      s.add(AGENT_A, Q1);
      s.removeAt(AGENT_A, 0);
      return s;
    },
    () => {
      const s = new QuoteDraftStore();
      s.add(AGENT_A, Q1);
      s.add(AGENT_A, Q2);
      s.markSent(AGENT_A, [Q1, Q2]);
      return s;
    },
  ];
  for (const build of sequences) {
    const store = build();
    store.clearAll();
    expect(store.getSnapshot().size).toBe(0);
    expect(store.ownerMutationSeq()).toBe(0);
    expect(store.exportForHandoff()).toEqual({});
    store.restoreFromHandoff({ [AGENT_A]: [Q3] });
    expect(store.getSnapshot().get(AGENT_A)).toEqual([Q3]);
  }
});

it("人动过手的那一份跳过不盖，别的对话照常恢复、互不影响", () => {
  const store = new QuoteDraftStore();
  store.add(AGENT_A, Q1);
  store.restoreFromHandoff({ [AGENT_A]: [Q3], [AGENT_B]: [Q2] });
  expect(Object.fromEntries(store.getSnapshot())).toEqual({ [AGENT_A]: [Q1], [AGENT_B]: [Q2] });
});
