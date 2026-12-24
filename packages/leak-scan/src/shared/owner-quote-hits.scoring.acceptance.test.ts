/**
 * #1686 验收预写：算分改严。样本全是现造的，种子固定。
 */
import { describe, expect, it } from "vitest";
import { createOwnerQuoteMatcher } from "../index.ts";
import {
  DEFAULT_LINK_RULE,
  expectedScore,
  freshText,
  seeded,
  type LinkRule,
} from "../testing/owner-quote-scoring-test-fixture.ts";

type Random = (below: number) => number;

interface Sample {
  readonly said: readonly string[];
  readonly sent: string;
}

type Make = (random: Random) => Sample;

const OUT_OF_REACH = 1_000_000;

function tokenSource(random: Random): (length: number) => string[] {
  const han = freshText();
  let word = 0;
  return (length) =>
    Array.from({ length }, () => {
      if (random(5) > 0) return han(1);
      word += 1;
      return `w${String(word)}`;
    });
}

function slice(tokens: readonly string[], random: Random): string[] {
  const from = random(Math.max(1, tokens.length - 8));
  return tokens.slice(from, from + 8 + random(30));
}

function edit(tokens: readonly string[], random: Random, make: (length: number) => string[]): string[] {
  const out = [...tokens];
  for (let n = random(4); n > 0; n -= 1) {
    const at = random(out.length + 1);
    if (random(2) === 0) out.splice(at, 1 + random(6));
    else out.splice(at, 0, ...make(1 + random(6)));
  }
  return out;
}

function makeFirst(random: Random): Sample {
  const make = tokenSource(random);
  const parts = Array.from({ length: 1 + random(3) }, () => make(6 + random(4)));
  const pick = (): string[] => parts[random(parts.length)] ?? [];
  const message = (): string[] =>
    Array.from({ length: 2 + random(4) }, () => [...make(random(9)), ...pick()]).flat().concat(make(random(9)));
  const said = Array.from({ length: 1 + random(2) }, message);
  const sent = Array.from({ length: 1 + random(3) }, () =>
    edit(slice(said[random(said.length)] ?? [], random), random, make),
  ).flat();
  return { said: said.map((tokens) => tokens.join(" ")), sent: sent.join(" ") };
}

function makeSecond(random: Random): Sample {
  const make = tokenSource(random);
  const base = make(7 + random(6));
  const said = [...make(random(10)), ...base, ...make(random(10))];
  const sent = Array.from({ length: 2 + random(5) }, () => [...edit(base, random, make), ...make(random(9))]).flat();
  return { said: [said.join(" ")], sent: sent.join(" ") };
}

function makeThird(random: Random): Sample {
  const letters = ["甲", "乙", "丙"].slice(0, 2 + random(2));
  const make = (length: number): string[] => Array.from({ length }, () => letters[random(letters.length)] ?? "甲");
  const message = make(14 + random(30));
  const sent = edit([...slice(message, random), ...slice(message, random)], random, make);
  return { said: [message.join("")], sent: sent.join("") };
}

interface Mismatch {
  readonly seed: number;
  readonly want: number;
  readonly got: number;
}

interface Tally {
  readonly tooLow: Mismatch[];
  readonly other: Mismatch[];
}

function compare(make: Make, rule: LinkRule, samples: number): Tally {
  const tally: Tally = { tooLow: [], other: [] };
  for (let seed = 1; seed <= samples; seed += 1) {
    const { said, sent } = make(seeded(seed));
    const matcher = createOwnerQuoteMatcher({
      ...rule,
      proseThresholdUnits: OUT_OF_REACH,
      unstrippedThresholdUnits: OUT_OF_REACH,
    });
    for (const message of said) matcher.addOwnerMessage(message);
    const want = expectedScore(said, sent, rule);
    const { proseScoreUnits, unstrippedScoreUnits } = matcher.inspect(sent);
    const got = Math.min(proseScoreUnits, unstrippedScoreUnits);
    const high = Math.max(proseScoreUnits, unstrippedScoreUnits);
    if (got < want) tally.tooLow.push({ seed, want, got });
    else if (high > want) tally.other.push({ seed, want, got: high });
  }
  return tally;
}

function firstFew(tally: Tally): { readonly count: number; readonly tooLow: unknown; readonly tooHigh: unknown } {
  return {
    count: tally.tooLow.length + tally.other.length,
    tooLow: tally.tooLow.slice(0, 3),
    tooHigh: tally.other.slice(0, 3),
  };
}

const CLEAN = { count: 0, tooLow: [], tooHigh: [] };

describe("算分改严", () => {
  it.each([
    ["第一组", makeFirst, 500],
    ["第二组", makeSecond, 300],
    ["第三组", makeThird, 500],
  ])("%s", (label, make, samples) => {
    expect(firstFew(compare(make, DEFAULT_LINK_RULE, samples)), label).toEqual(CLEAN);
  });

  it.each([
    ["第四组", { shingleK: 2, maxGapTokens: 1 }],
    ["第五组", { shingleK: 3, maxGapTokens: 3 }],
    ["第六组", { shingleK: 4, maxGapTokens: 5 }],
  ])("%s", (label, rule) => {
    expect(firstFew(compare(makeThird, rule, 200)), label).toEqual(CLEAN);
    expect(firstFew(compare(makeFirst, rule, 100)), label).toEqual(CLEAN);
  });

  it("第七组", () => {
    const wrong: number[] = [];
    for (let seed = 1001; seed <= 1600; seed += 1) {
      const { said, sent } = (seed % 2 === 0 ? makeFirst : makeSecond)(seeded(seed));
      const matcher = createOwnerQuoteMatcher();
      for (const message of said) matcher.addOwnerMessage(message);
      if (matcher.inspect(sent).matched !== expectedScore(said, sent) >= 20) wrong.push(seed);
    }
    expect(wrong.slice(0, 5)).toEqual([]);
  });
});
