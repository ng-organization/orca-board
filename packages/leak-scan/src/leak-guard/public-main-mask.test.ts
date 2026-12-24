import { describe, expect, it } from "vitest";
import {
  buildShingleKey,
  computePublicMainMask,
  createOwnerQuoteMatcher,
  DEFAULT_OWNER_QUOTE_SHINGLE_K,
  inspectTextWithPostingLookup,
  splitUnmaskedTokenRuns,
  stripCodeForProse,
  tokenizeMixedUnits,
  type PublicMainPosting,
  type PublicMainPostingLookup,
  type ShinglePosting,
} from "../index.ts";

function buildPublicMainLookup(
  files: readonly string[],
  shingleK = DEFAULT_OWNER_QUOTE_SHINGLE_K,
): PublicMainPostingLookup {
  const index = new Map<string, PublicMainPosting[]>();
  files.forEach((content, idx) => {
    const blobId = idx + 1;
    const tokens = tokenizeMixedUnits(content);
    for (let pos = 0; pos + shingleK <= tokens.length; pos += 1) {
      const key = buildShingleKey(tokens, pos, shingleK);
      const list = index.get(key) ?? [];
      list.push({ blobId, pos });
      index.set(key, list);
    }
  });
  return (key) => index.get(key);
}

function buildOwnerLookup(messages: readonly string[], shingleK = DEFAULT_OWNER_QUOTE_SHINGLE_K) {
  const matcher = createOwnerQuoteMatcher({ shingleK });
  for (const msg of messages) matcher.addOwnerMessage(msg);
  return matcher;
}

function inspectWithPublicMain(params: {
  readonly ownerMessages: readonly string[];
  readonly publicFiles: readonly string[];
  readonly text: string;
}): ReturnType<typeof inspectTextWithPostingLookup> {
  const proseIndex = new Map<string, ShinglePosting[]>();
  const rawIndex = new Map<string, ShinglePosting[]>();
  const k = DEFAULT_OWNER_QUOTE_SHINGLE_K;
  params.ownerMessages.forEach((msg, docIdx) => {
    const tokens = tokenizeMixedUnits(msg);
    for (let pos = 0; pos + k <= tokens.length; pos += 1) {
      const key = buildShingleKey(tokens, pos, k);
      for (const map of [proseIndex, rawIndex]) {
        const list = map.get(key) ?? [];
        list.push({ docIdx, pos });
        map.set(key, list);
      }
    }
  });
  return inspectTextWithPostingLookup({
    text: params.text,
    lookupPostings: (key, pass) => (pass === "prose" ? proseIndex.get(key) : rawIndex.get(key)),
    lookupPublicMainPostings: buildPublicMainLookup(params.publicFiles),
  });
}

describe("public-main mask", () => {
  it("subtracts verbatim >=20-unit spans in both prose and raw passes", () => {
    const enPublic =
      "Please always group release changelog notes by subsystem and place breaking changes before internal cleanups in every release note";
    const matcher = buildOwnerLookup([enPublic]);
    expect(matcher.inspect(`\`${enPublic}\``).matched).toBe(true);

    // Inline English code is stripped in prose pass and reaches raw pass (threshold 36).
    const resRaw = inspectWithPublicMain({
      ownerMessages: [enPublic],
      publicFiles: [`## Notes\n\n- ${enPublic}.\n`],
      text: `\`${enPublic}\``,
    });
    expect(resRaw.matched).toBe(false);

    const resProse = inspectWithPublicMain({
      ownerMessages: [enPublic],
      publicFiles: [enPublic],
      text: `Summary: ${enPublic}!`,
    });
    expect(resProse.matched).toBe(false);
  });

  it("does not subtract short (<20 units) public phrases inside an owner quote", () => {
    const head = "alpha bravo charlie delta";
    const shortPublic = "echo foxtrot golf hotel india"; // 5 words = 10 units (< 20)
    const tail = "juliet kilo lima mike november";
    const full = `${head} ${shortPublic} ${tail}`;
    const res = inspectWithPublicMain({
      ownerMessages: [full],
      publicFiles: [`unrelated prefix ${shortPublic} unrelated suffix`],
      text: full,
    });
    expect(res.matched).toBe(true);
    expect(res.mode).toBe("prose");
  });

  it("never combines two <20-unit matches from different offsets or files into one >=20-unit mask", () => {
    const partA = "one two three four five six seven eight nine"; // 9 words = 18 units (< 20)
    const partB = "ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen"; // 9 words = 18 units (< 20)
    const combined = `${partA} ${partB}`;

    // Same file at far-apart offsets, and across two different files:
    for (const publicFiles of [
      [`${partA} filler gap words here ${partB}`],
      [partA, partB],
    ]) {
      const res = inspectWithPublicMain({
        ownerMessages: [combined],
        publicFiles,
        text: combined,
      });
      expect(res.matched).toBe(true);
    }
  });

  it("masks repeated occurrences cleanly and isolates surrounding unmasked runs", () => {
    const pub = "alpha bravo charlie delta echo foxtrot golf hotel india juliet"; // 10 words = 20 units
    const tokens = tokenizeMixedUnits(`${pub} keep1 keep2 keep3 ${pub}`);
    const lookup = buildPublicMainLookup([`header ${pub} middle ${pub} footer`]);
    const mask = computePublicMainMask(tokens, lookup, 6, 20);
    const runs = splitUnmaskedTokenRuns(tokens, mask, 1);
    expect(runs.map((r) => r.map((t) => t.norm))).toEqual([["keep1", "keep2", "keep3"]]);
  });
});

describe("public paths: samples", () => {
  const first = "kit/depot/amber/intake-ledger.ts";
  const second = "kit/depot/birch/intake-ledger.ts";

  function matched(text: string): boolean {
    const matcher = createOwnerQuoteMatcher();
    matcher.addOwnerMessage(`${first}\n${second}`);
    const k = DEFAULT_OWNER_QUOTE_SHINGLE_K;
    const index = new Map<string, ShinglePosting[]>();
    const said = tokenizeMixedUnits(`${first}\n${second}`);
    for (let pos = 0; pos + k <= said.length; pos += 1) {
      const key = buildShingleKey(said, pos, k);
      index.set(key, [...(index.get(key) ?? []), { docIdx: 0, pos }]);
    }
    const publicMain: PublicMainPostingLookup = Object.assign(() => undefined, {
      isPublicPath: (path: string) => path === first || path === second,
    });
    return inspectTextWithPostingLookup({
      text,
      lookupPostings: (key) => index.get(key),
      lookupPublicMainPostings: publicMain,
    }).matched;
  }

  it("releases a clean list", () => {
    expect(matched(`${first}\n${second}`)).toBe(false);
  });

  it.each([
    ["sample 1", `${first} \`zz\` ${second}`],
    ["sample 2", `> ${first}\n> ${second}`],
  ])("keeps blocking %s", (label, text) => {
    expect(matched(text), label).toBe(true);
  });
});

describe("public paths: more samples", () => {
  const paths = "kit/depot/amber/intake-ledger.ts\nkit/depot/birch/intake-ledger.ts";
  const filler = "这里另有一段彼此毫无关系的现造内容";
  const sentence = "every amber crate gets weighed twice before anyone signs the morning sheet";
  const parts = ["绿色码头的", "装卸单先交", "给值班组长", "过目再封存"];
  const publicMain: PublicMainPostingLookup = Object.assign(() => undefined, {
    isPublicPath: (path: string) => paths.split("\n").includes(path),
  });

  function matched(said: string, sent: string): boolean {
    const indexOf = (text: string): ReadonlyMap<string, readonly ShinglePosting[]> => {
      const tokens = tokenizeMixedUnits(text);
      const index = new Map<string, ShinglePosting[]>();
      const k = DEFAULT_OWNER_QUOTE_SHINGLE_K;
      for (let pos = 0; pos + k <= tokens.length; pos += 1) {
        const key = buildShingleKey(tokens, pos, k);
        index.set(key, [...(index.get(key) ?? []), { docIdx: 0, pos }]);
      }
      return index;
    };
    const prose = indexOf(stripCodeForProse(said));
    const raw = indexOf(said);
    return inspectTextWithPostingLookup({
      text: sent,
      lookupPostings: (key, pass) => (pass === "prose" ? prose : raw).get(key),
      lookupPublicMainPostings: publicMain,
    }).matched;
  }

  it.each([
    ["sample 3", paths, `${paths}\n\n\`zz\``],
    ["sample 4", `\`${sentence}\`\n${paths}`, `${paths}\n${filler}\n${sentence}`],
    ["sample 5", `${paths}\n${parts.join(" `zz` ")}`, `${paths}\n${filler}\n${parts.join("")}`],
  ])("keeps blocking %s", (label, said, sent) => {
    expect(matched(said, sent), label).toBe(true);
  });
});
