export type ReplyLanguage = "off" | "zh" | "en";

/** Below these a reply is too short to tell. The numbers come from the samples of ADR 0038 and belong to this way of counting. */
const MIN_WORDS_FOR_ZH = 10;
const MIN_HAN_FOR_EN = 15;
const MIN_HAN_SHARE_FOR_ZH = 0.3;
const MAX_HAN_SHARE_FOR_EN = 0.5;

const FENCE = /^(?:`{3,}|~{3,})/u;
const INLINE_CODE = /`[^`\n]*`/gu;
const URL = /\b(?:https?|ssh|git|file):\/\/[!-~]+/giu;
/** One word, or a name whose parts are held together by punctuation. */
const WORD_OR_NAME = /[\p{Script=Latin}\d]+(?:['’_\-./\\]+[\p{Script=Latin}\d]+)*/gu;
const PLAIN_WORD = /^[\p{Script=Latin}'’]+$/u;
const HAN = /\p{Script=Han}/gu;

/** Leaves out code blocks, quoted lines and table rows. An open code block reaches to the end. */
function proseLines(reply: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of reply.split("\n")) {
    const text = line.trim();
    const mark: string | undefined = FENCE.exec(text)?.[0];
    if (fence !== null) {
      if (mark === text && mark.startsWith(fence)) fence = null;
    } else if (mark !== undefined && !text.slice(mark.length).includes("`")) fence = mark;
    else if (!text.startsWith(">") && !text.startsWith("|")) kept.push(line);
  }
  return kept.join("\n");
}

function countWords(prose: string): number {
  let words = 0;
  for (const { 0: token, index } of prose.matchAll(WORD_OR_NAME)) {
    const partOfPath = /[./\\_~-]/u.test(prose.charAt(index - 1)) || /[/\\_]/u.test(prose.charAt(index + token.length));
    if (!partOfPath && PLAIN_WORD.test(token)) words += 1;
  }
  return words;
}

export function judgeReplyLanguage(reply: string, language: ReplyLanguage): "ok" | "wrong" | "not_judged" {
  if (language === "off") return "not_judged";
  const prose = proseLines(reply).replace(INLINE_CODE, " ").replace(URL, " ");
  const words = countWords(prose);
  const han = prose.match(HAN)?.length ?? 0;
  if (language === "zh" ? words < MIN_WORDS_FOR_ZH : han < MIN_HAN_FOR_EN) return "not_judged";
  const share = han / (han + words);
  return (language === "zh" ? share < MIN_HAN_SHARE_FOR_ZH : share >= MAX_HAN_SHARE_FOR_EN) ? "wrong" : "ok";
}
