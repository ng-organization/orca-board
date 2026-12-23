import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { sanitizeAiOutput } from "./ai-output-sanitizer.ts";
import { sanitizeLogFields, sanitizeLogString, type SanitizerContext } from "./log-sanitizer.ts";

/** PGP 私钥跟别的私钥一样洗；公钥和签名排版一样，不许动。末尾两组连 PEM 一起测。内容全是编的。 */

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

const PEM_BODY = [FULL_LINE, FULL_LINE, "FAKETAIL9+/x=="];
const HALF_LINE = "KEBODYFAKEBODYFAKEBODYFA";

const KEY_TAILS = [
  { kind: "PEM", tail: [...PEM_BODY, "-----END PRIVATE KEY-----"] },
  { kind: "PEM，第一行只剩半行", tail: [HALF_LINE, ...PEM_BODY, "-----END RSA PRIVATE KEY-----"] },
  { kind: "PEM，只有一行正文", tail: [FULL_LINE, "-----END PRIVATE KEY-----"] },
  { kind: "PEM，只有一行正文，不满行", tail: [`${HALF_LINE}==`, "-----END PRIVATE KEY-----"] },
  { kind: "PGP", tail: [...BODY, end(PRIVATE)] },
  { kind: "PGP，第一行只剩半行", tail: [HALF_LINE, ...BODY, end(PRIVATE)] },
  { kind: "PGP，只有一行正文", tail: [FULL_LINE, "=aB3d", end(PRIVATE)] },
] as const;

const GLUED_HEADS = ['"', "'", "stderr: ", "输出 ", "…", "...", "部署日志：第 3 步 stderr: "] as const;

it.each(onEachSide(KEY_TAILS))(
  "补定 17：$side 里只剩后半截的私钥，第一行前面贴着引号、空格、冒号、省略号也洗掉：$kind（$how）",
  ({ pass, tail, newline }) => {
    const wrong = GLUED_HEADS.map((head) => ({
      out: pass(["第一行", head + tail.join(newline), "结论：重装"].join(newline)),
      want: ["第一行", head + WASHED, "结论：重装"].join(newline),
    })).filter(({ out, want }) => out !== want);
    expect(wrong).toEqual([]);
  },
);

const OutSchema = z.record(z.string(), z.string());

it.each(SIDES.flatMap((side) => KEY_TAILS.map((entry) => ({ ...side, ...entry }))))(
  "补定 17：$side 里 JSON 的值从私钥正文开始，洗完仍解析得开，别的字段还在：$kind",
  ({ pass, tail }) => {
    const recordOf = (key: string): Record<string, string> => ({ out: `${key}\n`, err: `stderr: ${key}\n结论：重装`, next: "重试" });
    expect(parseJson(pass(JSON.stringify(recordOf(tail.join("\n")))), OutSchema)).toEqual(recordOf(WASHED));
  },
);

it.each(KEY_TAILS)("补定 17：日志里异常的 message 从私钥正文开始，stack 里也不留正文：$kind", ({ tail }) => {
  const errorOf = (key: string): Error => {
    const err = new Error(key);
    err.stack = `Error: ${key}\n    at run (worker.ts:1:1)`;
    return err;
  };
  const at = "\n    at run (worker.ts:1:1)";
  expect(sanitizeLogFields({ err: errorOf(tail.join("\n")) }, CONTEXT)).toEqual({
    err: { name: "Error", message: WASHED, stack: `Error: ${WASHED}${at}` },
  });
});

const NESTED_LINE_BREAKS = [{ how: "换行", newline: "\n" }, { how: "回车换行", newline: "\r\n" }] as const;

it.each(SIDES.flatMap((side) =>
  KEY_TAILS.flatMap((entry) => NESTED_LINE_BREAKS.map((newline) => ({ ...side, ...entry, ...newline }))),
))("补定 17：$side 里 JSON 嵌了两层，私钥正文照样整块洗掉，里外都解析得开：$kind（$how）", ({ pass, tail, newline }) => {
  const recordOf = (key: string): Record<string, string> => ({
    out: `${key}${newline}`,
    log: ["第一行", key, "结论：重装"].join(newline),
    next: "重试",
  });
  const text = JSON.stringify({ inner: JSON.stringify(recordOf(tail.join(newline))), code: "1" });
  const outer = parseJson(pass(text), OutSchema);
  expect(outer["code"]).toBe("1");
  expect(parseJson(outer["inner"] ?? "", OutSchema)).toEqual(recordOf(WASHED));
});

it.each(SIDES)("补定 17：$side 里 JSON 嵌了两层，后面没有私钥 END 的一字不差", ({ pass }) => {
  const inner = JSON.stringify({ out: PEM_BODY.join("\n"), cert: [...PEM_BODY, "-----END CERTIFICATE-----"].join("\n") });
  const text = JSON.stringify({ inner, code: "1" });
  expect(pass(text)).toBe(text);
});

const GIT_HASHES = ["0123456789abcdef0123456789abcdef01234567", "89abcdef0123456789abcdef0123456789abcdef"];

const NOT_KEYS = [
  { kind: "贴着字的 base64 长文字", lines: [`stderr: ${FULL_LINE}`, FULL_LINE, "FAKETAIL9+/x=="] },
  { kind: "引号里的 base64 长文字", lines: [`{"out":"${FULL_LINE}`, FULL_LINE, '"}'] },
  { kind: "git 哈希", lines: [`commit ${GIT_HASHES.join(" ")}`, ...GIT_HASHES, `Merge: ${GIT_HASHES[0] ?? ""}`] },
  { kind: "证书的后半段", lines: [`stderr: ${FULL_LINE}`, ...PEM_BODY, "-----END CERTIFICATE-----"] },
  { kind: "PGP 公钥的后半段", lines: [`stderr: ${FULL_LINE}`, ...BODY, end("PUBLIC KEY BLOCK")] },
] as const;

it.each(onEachSide(NOT_KEYS))("补定 17：$side 里后面没有私钥 END 的一字不差：$kind（$how）", ({ pass, lines, newline }) => {
  const text = [...lines, "结论：重装"].join(newline);
  expect(pass(text)).toBe(text);
});

it.each(onEachSide(NOT_KEYS))("补定 17：$side 里另有一把私钥，隔着一句话的不受牵连：$kind（$how）", ({ pass, lines, newline }) => {
  const withKey = (key: string): string => [...lines, "下面是私钥：", key].join(newline);
  expect(pass(withKey([`stderr: ${FULL_LINE}`, "-----END PRIVATE KEY-----"].join(newline)))).toBe(withKey(`stderr: ${WASHED}`));
});
