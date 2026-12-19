import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

// #764 验收 5：docs/adr/0017-*.md 跟着改了。照仓库记「取代」的惯例（在原句所在段落就地注明「已被取代 / 原为……」），
// 检查：写明取代了原先「看板从不替人按键」那几句，原句还留着的地方都就地标了已取代；写明为什么（手动起的 AI 在手机上
// 没法答）；写明怎么核对屏幕（题、选项、光标）；写明只按选项键、不发自由文字如何专门挡住「考虑过的做法」里记过的
// 按错（等批准时发「no thanks」被当成同意）。

const ADR_DIR = resolve(import.meta.dirname, "../../../docs/adr");
const OLD_SENTENCES = ["看板从不替人按键", "看板从不往等你的 AI 终端里打字或按键"] as const;
const SUPERSEDED_MARK = /取代|原为|原先|原来|不再|改为|已改|\d{4}-\d{2}-\d{2} ?改/u;

function readAdr0017(): string {
  const name = readdirSync(ADR_DIR).find((file) => file.startsWith("0017-") && file.endsWith(".md"));
  if (name === undefined) throw new Error("docs/adr/0017-*.md is missing");
  return readFileSync(join(ADR_DIR, name), "utf8");
}

/** Paragraphs and list items, each as one piece of text. */
function pieces(markdown: string): readonly string[] {
  return markdown.split(/\n\s*\n|\n(?=\s*[-*] )/u).map((piece) => piece.replace(/\s+/gu, " ").trim()).filter((piece) => piece.length > 0);
}

it("#764 验收 5（ADR 0017 已同步更新取代段落与防按错机制）：写明取代了「看板从不替人按键」等原句、原句处都就地标了已取代，写明原因、屏幕核对与只按选项键防按错", () => {
  const all = pieces(readAdr0017());
  const quotesOld = (piece: string): boolean => OLD_SENTENCES.some((sentence) => piece.includes(sentence));

  expect(all.filter((piece) => piece.includes("取代") && quotesOld(piece)).length, "有一段写明取代了原先「看板从不替人按键」那几句").toBeGreaterThan(0);
  expect(all.filter((piece) => quotesOld(piece) && !SUPERSEDED_MARK.test(piece)), "还留着原句的段落都就地标了已取代 / 原为……，不再当现行规矩").toEqual([]);
  expect(all.filter((piece) => piece.includes("手动起") && piece.includes("手机")).length, "写明为什么改：手动起的 AI 在手机上没法答").toBeGreaterThan(0);
  expect(all.filter((piece) => piece.includes("核对") && /终端画面|屏幕|画面/u.test(piece) && piece.includes("光标") && piece.includes("选项")).length, "写明按键前怎么核对屏幕：题、选项、光标").toBeGreaterThan(0);
  expect(all.filter((piece) => piece.includes("按错") && /自由文字|no thanks/u.test(piece) && /批准|拒绝/u.test(piece)).length, "写明只按选项键、不发自由文字如何专门挡住记过的按错").toBeGreaterThan(0);
  expect(all.filter((piece) => /白名单|只按/u.test(piece) && /键/u.test(piece)).length, "写明只放行导航/选项键（按键白名单）").toBeGreaterThan(0);
});
