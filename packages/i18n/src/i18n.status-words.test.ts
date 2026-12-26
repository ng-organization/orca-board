import { expect, it } from "vitest";
import { enMessages, zhCnMessages } from "./index.ts";


const STATUS_KEYS = {
  working: "board.status_working",
  new_reply: "board.status_new_reply",
  idle: "board.status_idle",
  unreported: "board.status_unreported",
  waiting_approval: "board.status_waiting_approval",
  waiting_answer: "board.status_waiting_answer",
  waiting_login: "board.status_waiting_login",
  error: "board.status_error",
} as const;
type StatusName = keyof typeof STATUS_KEYS;

const WANTED: Readonly<Record<"zh-CN" | "en", Readonly<Record<StatusName, string>>>> = {
  "zh-CN": {
    working: "处理中",
    new_reply: "待查看",
    idle: "完成",
    unreported: "未知",
    waiting_approval: "等你 · 要批准",
    waiting_answer: "等你 · 要回答",
    waiting_login: "等你 · 要登录",
    error: "出错",
  },
  en: {
    working: "Processing",
    new_reply: "To review",
    idle: "Done",
    unreported: "Unknown",
    waiting_approval: "Waiting · Approval",
    waiting_answer: "Waiting · Answer",
    waiting_login: "Waiting · Login",
    error: "Error",
  },
};

const DICTIONARIES: Readonly<Record<"zh-CN" | "en", Readonly<Record<string, unknown>>>> = {
  "zh-CN": zhCnMessages,
  en: enMessages,
};

function statusTexts(locale: "zh-CN" | "en"): Record<string, unknown> {
  const dictionary = DICTIONARIES[locale];
  return Object.fromEntries(Object.entries(STATUS_KEYS).map(([status, key]) => [status, dictionary[key]]));
}

it("#458 标准 1 词典：中文词典里四个状态叫「处理中」「待查看」「完成」「未知」，要批准、要回答、要登录、出错四条跟改前一字不差", () => {
  expect(statusTexts("zh-CN")).toEqual(WANTED["zh-CN"]);
});

it("#458 标准 1 词典：英文词典里四个状态叫 Processing、To review、Done、Unknown，要批准、要回答、要登录、出错四条跟改前一字不差", () => {
  expect(statusTexts("en")).toEqual(WANTED.en);
});

const OLD_WORDS: Readonly<Record<"zh-CN" | "en", RegExp>> = {
  "zh-CN": /在干活|有新回复|空着|不报状态/u,
  en: /\bworking\b|\bnew[ _]reply\b|\bidle\b|\bunreported\b|\bnot reporting status\b/iu,
};

const NOT_ABOUT_STATUS: ReadonlySet<string> = new Set([
  "cli.help.option_run_cwd",
  "board.ci_runner_idle",
]);

function textsOf(value: unknown): readonly string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(textsOf);
  return [];
}

function entriesUsingOldWords(locale: "zh-CN" | "en"): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [key, value] of Object.entries(DICTIONARIES[locale])) {
    if (NOT_ABOUT_STATUS.has(key)) continue;
    const hit = textsOf(value).find((text) => OLD_WORDS[locale].test(text));
    if (hit !== undefined) found[key] = hit;
  }
  return found;
}

it("#458 标准 3 别的文字：中文词典里所有条目都不再用「在干活」「有新回复」「空着」「不报状态」指这几个状态", () => {
  expect(entriesUsingOldWords("zh-CN")).toEqual({});
});

it("#458 标准 3 别的文字：英文词典里所有条目都不再用 Working、New reply、Idle、Unreported（及 new_reply、not reporting status）指这几个状态", () => {
  expect(entriesUsingOldWords("en")).toEqual({});
});
