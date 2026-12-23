import { expect, it } from "vitest";
import { z } from "zod";
import { sanitizeAiOutput } from "./ai-output-sanitizer.ts";
import { sanitizeLogString, type SanitizerContext } from "./log-sanitizer.ts";

/** PGP 私钥跟别的私钥一样洗；公钥和签名排版一样，不许动。内容全是编的。 */

const CONTEXT: SanitizerContext = { homeDir: "/srv/people/alice", hostName: "secret-workstation" };
const WASHED = "[redacted-private-key]";

const LOG = { side: "日志", pass: (text: string): string => sanitizeLogString(text, CONTEXT) };
const OUTPUT = { side: "出口", pass: (text: string): string => z.string().parse(sanitizeAiOutput(text, CONTEXT)) };
const SIDES = [LOG, OUTPUT] as const;

const NEWLINES = [
  { how: "真换行", newline: "\n" },
  { how: "回车换行", newline: "\r\n" },
  { how: "转义换行", newline: String.raw`\n` },
] as const;

const FULL_LINE = "FAKEBODY".repeat(8);
const HEADERS = ["Version: GnuPG v2", "Comment: made up for tests", ""];
const BODY = [FULL_LINE, FULL_LINE, "FAKETAIL9+/x==", "=aB3d"];

function begin(label: string): string {
  return `-----BEGIN PGP ${label}-----`;
}

function end(label: string): string {
  return `-----END PGP ${label}-----`;
}

function onEachSide<T extends object>(cases: readonly T[]): ((typeof SIDES)[number] & (typeof NEWLINES)[number] & T)[] {
  return SIDES.flatMap((side) =>
    cases.flatMap((entry) => NEWLINES.map((newline) => ({ ...side, ...entry, ...newline }))),
  );
}

const PRIVATE = "PRIVATE KEY BLOCK";

const CUT_TAILS = [
  { kind: "半行开头，末尾有一行校验码", before: ["部署日志"], tail: ["KEBODY", ...BODY] },
  { kind: "正文最后一行是满的", before: ["部署日志"], tail: ["KEBODY", FULL_LINE, FULL_LINE, "=aB3d"] },
  { kind: "正文末行没有补位的等号", before: ["部署日志"], tail: ["KEBODY", FULL_LINE, "FAKETAIL9", "=aB3d"] },
  { kind: "只剩短的末行和校验码", before: ["部署日志"], tail: ["FAKETAIL9+/x==", "=aB3d"] },
  { kind: "只剩校验码", before: ["部署日志"], tail: ["=aB3d"] },
  { kind: "带 Version 头和空行", before: ["部署日志"], tail: [...HEADERS, ...BODY] },
  { kind: "前面有英文句子", before: ["部署日志", "deploy failed at step 3"], tail: ["KEBODY", ...BODY] },
  { kind: "前面有带冒号的普通句子", before: ["部署日志", "deploy: failed at step 3"], tail: ["KEBODY", ...BODY] },
  {
    kind: "前面有一块完整的公钥",
    before: [begin("PUBLIC KEY BLOCK"), "", ...BODY, end("PUBLIC KEY BLOCK"), "下面是私钥："],
    tail: ["KEBODY", ...BODY],
  },
] as const;

it.each(onEachSide(CUT_TAILS))(
  "补定 5（补）：$side 里只有 END 的 PGP 私钥整块洗掉，前后的话留着：$kind（$how）",
  ({ pass, before, tail, newline }) => {
    const out = pass([...before, ...tail, end(PRIVATE), "结论：重装"].join(newline));
    expect(out).toBe([...before, WASHED, "结论：重装"].join(newline));
  },
);

const FULL_KEYS = [
  { kind: "带头和空行", block: [begin(PRIVATE), ...HEADERS, ...BODY, end(PRIVATE)] },
  { kind: "只有空行，没有头", block: [begin(PRIVATE), "", ...BODY, end(PRIVATE)] },
] as const;

it.each(onEachSide(FULL_KEYS))("补定 5（补）：$side 里完整的 PGP 私钥：$kind（$how）", ({ side, pass, block, newline }) => {
  const out = pass(["部署日志", ...block, "两块中间的话", ...block, "结论：重装"].join(newline));
  // 日志照旧整段换掉，出口只换 BEGIN 到 END。
  const kept = ["部署日志", WASHED, "两块中间的话", WASHED, "结论：重装"].join(newline);
  expect(out).toBe(side === "日志" ? WASHED : kept);
});

it.each(onEachSide([{ block: [begin(PRIVATE), ...HEADERS, ...BODY.slice(0, 2)] }]))(
  "补定 5（补）：$side 里 PGP 私钥缺了 END，从 BEGIN 洗到末尾（$how）",
  ({ side, pass, block, newline }) => {
    const out = pass(["部署日志", ...block].join(newline));
    expect(out).toBe(side === "日志" ? WASHED : ["部署日志", WASHED].join(newline));
  },
);

const NOT_PRIVATE = ["PUBLIC KEY BLOCK", "SIGNATURE", "MESSAGE"].flatMap((label) => [
  { kind: `完整的 ${label}`, block: [begin(label), ...HEADERS, ...BODY, end(label)] },
  { kind: `只有后半段的 ${label}`, block: ["KEBODY", ...BODY, end(label)] },
]);

it.each(onEachSide(NOT_PRIVATE))("补定 5（补）：$side 里不是私钥的 PGP 块一字不差：$kind（$how）", ({ pass, block, newline }) => {
  const text = ["部署日志", ...block, "结论：重装"].join(newline);
  expect(pass(text)).toBe(text);
});
