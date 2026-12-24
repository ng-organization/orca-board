/**
 * 算分改严：现造样本上，改之前拦下的现在一条都不许放。种子固定。
 */
import { describe, expect, it } from "vitest";
import { createOwnerQuoteMatcher } from "../index.ts";
import { scoreBefore } from "../testing/owner-quote-scoring-before-test-fixture.ts";
import { seeded } from "../testing/owner-quote-scoring-test-fixture.ts";

type Random = (below: number) => number;

interface Sample {
  readonly said: readonly string[];
  readonly sent: string;
}

const han = (at: number): string => String.fromCodePoint(0x4e00 + at);
const phraseRandom = seeded(7);
const PHRASES = Array.from({ length: 400 }, () =>
  Array.from({ length: 2 + phraseRandom(5) }, () => han(phraseRandom(600))).join(""),
);

function sentence(random: Random, pool: number): string {
  return Array.from({ length: 2 + random(10) }, () => (random(4) === 0 ? "，" : "") + (PHRASES[random(pool)] ?? "")).join("");
}

function group1(random: Random): Sample {
  const long = (): string => sentence(random, 4) + sentence(random, 4);
  return { said: [long(), long()], sent: long() };
}

function group2(random: Random): Sample {
  const message = sentence(random, 60) + sentence(random, 60);
  const from = random(Math.max(1, message.length - 30));
  return { said: [message], sent: message.slice(from, from + 12 + random(40)) };
}

function group3(random: Random): Sample {
  const message = sentence(random, 40) + sentence(random, 40);
  const chars = Array.from(message).slice(random(10), 60 + random(30));
  for (let n = random(5); n > 0; n -= 1) {
    chars.splice(random(chars.length), random(2) === 0 ? 1 + random(8) : 0, ...Array.from(sentence(random, 400)).slice(0, random(8)));
  }
  return { said: [message], sent: chars.join("") };
}

function group4(random: Random): Sample {
  const block = sentence(random, 400);
  const message = `${block}，${sentence(random, 400)}${block}`;
  return { said: [message], sent: random(2) === 0 ? block : message.slice(random(8), 20 + random(40)) };
}

function matchedNow({ said, sent }: Sample): boolean {
  const matcher = createOwnerQuoteMatcher();
  for (const message of said) matcher.addOwnerMessage(message);
  return matcher.inspect(sent).matched;
}

describe("算分改严：改之前拦下的照样拦", () => {
  it.each([
    ["样本 1", group1],
    ["样本 2", group2],
    ["样本 3", group3],
    ["样本 4", group4],
  ])("%s", (label, make) => {
    let before = 0;
    const released: number[] = [];
    for (let seed = 1; seed <= 600; seed += 1) {
      const sample = make(seeded(seed * 31));
      if (scoreBefore(sample.said, sample.sent) < 20) continue;
      before += 1;
      if (!matchedNow(sample)) released.push(seed);
    }

    expect(before, label).toBeGreaterThan(30);
    expect(released, label).toEqual([]);
  });
});
