/**
 * 公开路径放行的随机造句：固定种子，原话和路径全是现造的。
 * 放过的样本里，不许有一段带着路径以外的原话、长到本来该拦。
 */
import { describe, expect, it } from "vitest";
import { buildShingleKey, inspectTextWithPostingLookup, stripCodeForProse, tokenizeMixedUnits, type ShinglePosting } from "../../index.ts";

type Random = (below: number) => number;

/** 固定种子的小生成器：同一个种子出同一批样本。 */
function seeded(seed: number): Random {
  let state = seed >>> 0;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 16) % below;
  };
}

const PATHS = [
  "kit/depot/amber/intake-ledger.ts",
  "kit/depot/birch/intake-ledger.ts",
  "tools/relay/queue/retry/backoff-window-handler-for-poison.ts",
  "docs/handover/plan.md",
];
const WORDS = ["这个先别动", "等我看过再说", "删", "never touch before launch day", "wait for me", "先别合"];
const WRAPS: readonly ((text: string) => string)[] = [
  (text) => text,
  (text) => text,
  (text) => `\`${text}\``,
  (text) => `\n\`\`\`ts\n${text}\n\`\`\`\n`,
  (text) => `\n> ${text}\n`,
  (text) => `"${text}"`,
  (text) => `\n~~~\n${text}\n~~~\n`,
];
const LISTING = `\n\n\`\`\`json\n[${PATHS.map((path) => `"${path}"`).join(", ")}]\n\`\`\``;
const PUBLIC = new Set(PATHS);
const K = 6;
const LINE = 20;

function pick<T>(random: Random, items: readonly T[]): T {
  const item = items[random(items.length)];
  if (item === undefined) throw new Error("no items to pick from");
  return item;
}

function sample(random: Random): { readonly said: string; readonly sent: string } {
  const parts = Array.from({ length: 2 + random(3) }, () => pick(random, random(2) === 0 ? WORDS : PATHS));
  const written = (joints: readonly string[]): string => parts.map((part) => pick(random, WRAPS)(part)).join(pick(random, joints));
  const extra = random(3) === 0 ? LISTING : "";
  return { said: written([" ", "\n"]), sent: written([" ", "\n", ", "]) + extra };
}

function indexOf(text: string): ReadonlyMap<string, readonly ShinglePosting[]> {
  const tokens = tokenizeMixedUnits(text);
  const index = new Map<string, ShinglePosting[]>();
  for (let pos = 0; pos + K <= tokens.length; pos += 1) {
    const key = buildShingleKey(tokens, pos, K);
    index.set(key, [...(index.get(key) ?? []), { docIdx: 0, pos }]);
  }
  return index;
}

/** 两边原文有没有一段连续相同、够线、且带着整条公开路径以外的字。 */
function quotesMoreThanPaths(said: string, sent: string): boolean {
  const inPath = sent.split(/[ \r\n"',]+/u).flatMap((piece) => tokenizeMixedUnits(piece).map(() => PUBLIC.has(piece)));
  const ours = tokenizeMixedUnits(sent);
  const theirs = tokenizeMixedUnits(said);
  const runFrom = (i: number, j: number): boolean => {
    let units = 0;
    let outside = false;
    for (let n = 0; ours[i + n] !== undefined && ours[i + n]?.norm === theirs[j + n]?.norm; n += 1) {
      units += ours[i + n]?.weight ?? 0;
      outside ||= inPath[i + n] !== true;
      if (outside && units >= LINE) return true;
    }
    return false;
  };
  return [...ours.keys()].some((i) => [...theirs.keys()].some((j) => runFrom(i, j)));
}

function judgeSample({ said, sent }: { readonly said: string; readonly sent: string }): "released" | "other" {
  const prose = indexOf(stripCodeForProse(said));
  const raw = indexOf(said);
  const lookupPostings = (key: string, pass: "prose" | "raw") => (pass === "prose" ? prose : raw).get(key);
  if (!inspectTextWithPostingLookup({ text: sent, lookupPostings }).matched) return "other";
  const lookupPublicMainPostings = Object.assign(() => undefined, { isPublicPath: (path: string) => PUBLIC.has(path) });
  const released = !inspectTextWithPostingLookup({ text: sent, lookupPostings, lookupPublicMainPostings }).matched;
  return released ? "released" : "other";
}

describe("公开路径放行：随机造句", () => {
  it.each([
    ["第 1 组", 7],
    ["第 2 组", 101],
    ["第 3 组", 90210],
  ])("%s", (label, seed) => {
    const random = seeded(seed);
    let released = 0;
    const leaked: { said: string; sent: string }[] = [];
    for (let n = 0; n < 6000; n += 1) {
      const made = sample(random);
      if (judgeSample(made) !== "released") continue;
      released += 1;
      if (quotesMoreThanPaths(made.said, made.sent)) leaked.push(made);
    }

    expect(released, label).toBeGreaterThan(20);
    expect(leaked, label).toEqual([]);
  });
});
