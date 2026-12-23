// @vitest-environment happy-dom
// 命令怎么显示，以及换卡时焦点归谁：正在打密码时这条没了，剩下的按键不能落进下一条的密码框。密码是假的。
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  SERVER_START, advance, card, cardButton, cardText, mountAskpass, passwordInput, serverTimeAfter, startDeviceClock, typePassword, type AskpassRequest,
} from "../testing/questions/askpass-approval-test-fixture.tsx";
import { quoteArgument, revealText } from "./askpass-approval.ts";

function request(requestId: string): AskpassRequest {
  return {
    requestId, program: "sudo", argv: ["true"], cwd: "/srv/demo", reason: "测试用途", terminalLabel: null,
    prompt: "Password:", attempt: 1, requestedAt: SERVER_START, expiresAt: serverTimeAfter(30_000),
  };
}
const [A, B] = [request("req-a"), request("req-b")];

beforeEach(() => { startDeviceClock(); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("正在打密码时换成下一条：新卡不抢焦点", async () => {
  const mounted = mountAskpass({ requests: [A, B] });
  expect(document.activeElement).toBe(passwordInput());
  typePassword("half");
  mounted.update({ requests: [B] });
  await advance(0);
  expect(document.activeElement).not.toBe(passwordInput());
});

it("打到一半过期、随后换成下一条：新卡也不抢焦点", async () => {
  const mounted = mountAskpass({ requests: [A, { ...B, expiresAt: serverTimeAfter(90_000) }] });
  typePassword("half");
  await advance(31_000);
  expect(passwordInput().disabled).toBe(true);
  mounted.update({ requests: [{ ...B, expiresAt: serverTimeAfter(90_000) }] });
  await advance(0);
  expect(document.activeElement).not.toBe(passwordInput());
});

it("提交完再来下一条：新卡照常自动聚焦", async () => {
  const mounted = mountAskpass({ requests: [A, B] });
  typePassword("whole");
  cardButton("批准执行").click();
  await advance(0);
  await mounted.approvals[0]?.settle({ ok: true });
  mounted.update({ requests: [B] });
  await advance(0);
  expect(document.activeElement).toBe(passwordInput());
});

it("还没打字、到 0 停用后换成下一条：新卡不抢焦点", async () => {
  const later = { ...B, expiresAt: serverTimeAfter(90_000) };
  const mounted = mountAskpass({ requests: [A, later] });
  expect(document.activeElement).toBe(passwordInput());
  await advance(30_300);
  mounted.update({ requests: [later] });
  await advance(0);
  expect(document.activeElement).not.toBe(passwordInput());
});

it("还没打字、请求被取消：紧接着来的新卡不抢焦点，几秒后来的照常自动聚焦", async () => {
  for (const [gapMs, focused] of [[1_000, false], [10_000, true]] as const) {
    const mounted = mountAskpass({ requests: [A] });
    mounted.update({ requests: [] });
    await advance(gapMs);
    mounted.update({ requests: [{ ...B, expiresAt: serverTimeAfter(90_000) }] });
    await advance(0);
    expect.soft(document.activeElement === passwordInput(), `隔 ${String(gapMs)} 毫秒`).toBe(focused);
    cleanup();
  }
  expect.hasAssertions();
});

it("倒计时到 0 时密码框清空", async () => {
  mountAskpass({ requests: [A] });
  typePassword("假密码");
  await advance(31_000);
  expect(passwordInput().value).toBe("");
});

it("提交中请求没了、结果一直不来：交出去的字节也清零", async () => {
  const mounted = mountAskpass({ requests: [A] });
  typePassword("假密码");
  cardButton("批准执行").click();
  await advance(0);
  mounted.update({ requests: [] });
  await advance(0);
  expect(mounted.approvals[0]?.password.every((byte) => byte === 0)).toBe(true);
});

it("显示程序的提示语；只有 sudo 再次要密码时才说上次不对", () => {
  const again = { ...A, attempt: 2, prompt: "Enter same passphrase again:\\\u202e" };
  for (const program of ["ssh-keygen", "ssh-add"] as const) {
    mountAskpass({ requests: [{ ...again, program, argv: [program] }] });
    expect.soft(cardText()).toContain("Enter same passphrase again:\\\\\\u{202e}");
    expect.soft(cardText(), program).not.toContain("密码不对");
    cleanup();
  }
  mountAskpass({ requests: [again] });
  expect(cardText()).toContain("密码不对");
});

it("每个参数各在自己的一块里；工作目录同一套写法；用途和终端名的反斜杠也转义", () => {
  mountAskpass({ requests: [{ ...A, argv: ["a\ua78c \ua78cb", "c"], cwd: "/srv/x ", reason: "第一行\\n第二行", terminalLabel: "t\\n" }] });
  expect([...card().querySelectorAll("bdo[data-argument]")].map((el) => el.textContent)).toEqual(["'a\\u{a78c} \\u{a78c}b'", "'c'", "'/srv/x '"]);
  expect(cardText()).toContain("第一行\\\\n第二行");
  expect(cardText()).toContain("t\\\\n");
});

it("参数里的引号、反斜杠、形近引号和反斜杠、没有依附的组合符号写成转义；正常的重音字母不动", () => {
  expect(["it's", "a\\b", "$HOME", "", "cafe\u0301"].map(quoteArgument)).toEqual(["'it\\'s'", "'a\\\\b'", "'$HOME'", "''", "'cafe\u0301'"]);
  for (const code of [0x2019, 0x2032, 0x2bc, 0xff07, 0x201c, 0xa78c, 0xff3c, 0x2216, 0x29f5]) {
    expect.soft(quoteArgument(`a${String.fromCodePoint(code)}`)).toBe(`'a\\u{${code.toString(16)}}'`);
  }
  expect(quoteArgument("\u0338\u0301x /\u0338")).toBe("'\\u{338}\\u{301}x /\\u{338}'");
});

it("说明文字：看不见或冒充空格的字符写成转义，普通空格、中文、标点、引号和表情不动", () => {
  expect(revealText("项目 A，“好”😀")).toBe("项目 A，“好”😀");
  for (const code of [0x00, 0x1b, 0x7f, 0x85, 0xa0, 0xad, 0x34f, 0x200b, 0x202e, 0x2028, 0x2066, 0x2800, 0x3000, 0x3164, 0xfe0f, 0xfeff, 0xe0041]) {
    expect.soft(revealText(`a${String.fromCodePoint(code)}b`)).toBe(`a\\u{${code.toString(16)}}b`);
  }
  expect(revealText("a\r\n\tb")).toBe("a\\r\\n\\tb");
});

it("连着换三张：没聚焦的第二张 6 秒后也被取消，第三张不抢焦点；再过 5 秒来的照常自动聚焦", async () => {
  const [second, third, fourth] = ["req-2", "req-3", "req-4"].map((id) => ({ ...request(id), expiresAt: serverTimeAfter(90_000) }));
  if (second === undefined || third === undefined || fourth === undefined) throw new Error("missing sample requests");
  const mounted = mountAskpass({ requests: [A] });
  expect(document.activeElement).toBe(passwordInput());
  mounted.update({ requests: [second] });
  await advance(6_000);
  expect(document.activeElement).not.toBe(passwordInput());
  mounted.update({ requests: [third] });
  await advance(0);
  expect(document.activeElement).not.toBe(passwordInput());
  mounted.update({ requests: [] });
  await advance(5_000);
  mounted.update({ requests: [fourth] });
  await advance(0);
  expect(document.activeElement).toBe(passwordInput());
});

it("一个字母叠很多组合符号：原样留 2 个，多的写成转义；画出来是空白的 U+1D159 也转义", () => {
  const stacked = `a${"\u0301".repeat(40)}b`;
  const shown = `a\u0301\u0301${"\\u{301}".repeat(38)}b`;
  expect(quoteArgument(stacked)).toBe(`'${shown}'`);
  expect(revealText(stacked)).toBe(shown);
  expect(revealText("a\u034f\u0338")).toBe("a\\u{34f}\\u{338}");
  expect(quoteArgument("a\u{1d159}b")).toBe("'a\\u{1d159}b'");
});
