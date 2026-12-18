import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { GLOSSARY_TERMS } from "../index.ts";

// #563 验收第 6 条（按 #727 决定第 93 条更新）：「置顶」收进 GLOSSARY.md（别说：钉住），contract 里的正式词清单（GLOSSARY_TERMS）补齐。
// 只看外面看得到的：词汇表的正文、contract 导出的正式词清单。

const GLOSSARY_PATH = resolve(import.meta.dirname, "../../../../GLOSSARY.md");
const FORMAL_TERM_LINE = /^\*\*([^*\r\n]+)\*\*：/u;

async function glossaryLines(): Promise<readonly string[]> {
  return (await readFile(GLOSSARY_PATH, "utf8")).split(/\r?\n/u);
}

/** The lines of the entry for `term`, from its `**term**：` line up to the next formal term or heading. */
function entryOf(lines: readonly string[], term: string): readonly string[] | null {
  const start = lines.findIndex((line) => FORMAL_TERM_LINE.exec(line)?.[1] === term);
  if (start < 0) return null;
  const heading = lines[start] ?? "";
  const inline = heading.slice(heading.indexOf("：") + 1).trim();
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => FORMAL_TERM_LINE.test(line) || line.startsWith("#"));
  const body = end < 0 ? rest : rest.slice(0, end);
  return inline.length > 0 ? [inline, ...body] : body;
}

it("#563-6 GLOSSARY.md 收了正式词「置顶」，有释义，「别说」里有「钉住」", async () => {
  const entry = entryOf(await glossaryLines(), "置顶");
  expect(entry, "GLOSSARY.md 有 **置顶**： 这一条").not.toBeNull();
  const lines = entry ?? [];
  const avoid = lines.find((line) => line.startsWith("_别说_："));
  expect(avoid, "「置顶」这一条有 _别说_： 行").toBeDefined();
  const avoidTerms = (avoid ?? "").slice("_别说_：".length).split(/[、，,]/u).map((term) => term.trim());
  expect(avoidTerms, "「别说」里有「钉住」").toContain("钉住");
  expect(lines.filter((line) => line.trim().length > 0 && !line.startsWith("_别说_：")).length, "「置顶」有释义").toBeGreaterThan(0);
});

it("#563-6 contract 的正式词清单补齐：GLOSSARY_TERMS 跟 GLOSSARY.md 的正式词一样多，且收了「置顶」对应的机器名（pin…）", async () => {
  const formalTerms = (await glossaryLines()).flatMap((line) => {
    const term = FORMAL_TERM_LINE.exec(line)?.[1];
    return term === undefined ? [] : [term];
  });
  expect(formalTerms, "GLOSSARY.md 里有「置顶」").toContain("置顶");
  expect(Object.keys(GLOSSARY_TERMS).length, "GLOSSARY_TERMS 的条数等于 GLOSSARY.md 的正式词条数").toBe(formalTerms.length);
  expect(Object.values(GLOSSARY_TERMS).filter((name) => /^pin/u.test(name)), "GLOSSARY_TERMS 里有「置顶」的机器名").toHaveLength(1);
});
