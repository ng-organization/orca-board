// #1084 验收测试共用：界面文字检查。
// 禁用词：GLOSSARY.md 里每条「别说」的词现读现用（跟词汇表保持同步），再加 #458 停用的英文状态旧叫法；
// 中文旧叫法（#343、#458）由各测试文件拆开再拼后传进来，免得测试文件自己撞上全仓旧词扫描。
import { readTextFile } from "../style-checks/board-files-test-fixture.ts";

export const HAN_RE = /\p{Script=Han}/u;

// happy-dom 里 new URL(相对路径, import.meta.url) 会解析成 http 地址，这里按 file 路径自己拼到仓库根目录。
function repoRootFileUrl(fileName: string): URL {
  const parts = import.meta.url.split("/");
  return new URL([...parts.slice(0, parts.length - 6), fileName].join("/"));
}

const GLOSSARY_AVOID_LINE = /^_别说_：(.+)$/u;
const RETIRED_EN_STATUS_WORDS: readonly RegExp[] = [/\bworking\b/iu, /\bidle\b/iu, /\bnew[ _]reply\b/iu, /\bunreported\b/iu];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function readGlossaryAvoidTerms(): readonly string[] {
  const terms: string[] = [];
  for (const line of readTextFile(repoRootFileUrl("GLOSSARY.md")).split("\n")) {
    const match = GLOSSARY_AVOID_LINE.exec(line.trim());
    if (match?.[1] !== undefined) terms.push(...match[1].split(/[、,，]/u).map((term) => term.trim()).filter((term) => term.length > 0));
  }
  if (terms.length === 0) throw new Error("GLOSSARY.md has no avoid terms; glossary format changed?");
  return terms;
}

export type ForbiddenWordFinder = (text: string) => readonly string[];

/** 造一个禁用词查找函数：中文词按子串找，英文词按整词、不分大小写（含复数）找。 */
export function forbiddenWordFinder(extraZh: readonly string[]): ForbiddenWordFinder {
  const glossary = readGlossaryAvoidTerms();
  const zhWords = [...glossary.filter((term) => HAN_RE.test(term)), ...extraZh];
  const enPatterns = [
    ...glossary.filter((term) => !HAN_RE.test(term)).map((term) => new RegExp(`\\b${escapeRegExp(term)}s?\\b`, "iu")),
    ...RETIRED_EN_STATUS_WORDS,
  ];
  return (text) => [
    ...zhWords.filter((word) => text.includes(word)),
    ...enPatterns.flatMap((re) => re.exec(text)?.[0] ?? []),
  ];
}

/** 一个元素给人看的文字：正文、aria-label、title、placeholder。 */
export function visibleCopyOf(el: Element): string {
  const parts = [el.textContent];
  for (const node of [el, ...el.querySelectorAll("*")]) {
    for (const attr of ["aria-label", "title", "placeholder"]) {
      const value = node.getAttribute(attr);
      if (value !== null) parts.push(value);
    }
  }
  return parts.join(" ");
}

/** 去掉真实数据里的名字（项目名、AI 名、设备名）后，英文界面不该再剩中文，剩了就是写死的中文。 */
export function stripNames(text: string, names: readonly string[]): string {
  return names.reduce((acc, name) => acc.split(name).join(" "), text);
}
