// @vitest-environment happy-dom
// 命令怎么显示，以及换卡时焦点归谁：正在打密码时这条没了，剩下的按键不能落进下一条的密码框。密码是假的。
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  SERVER_START, advance, cardButton, mountAskpass, passwordInput, serverTimeAfter, startDeviceClock, typePassword, type AskpassRequest,
} from "../testing/conversation/askpass-approval-test-fixture.tsx";
import { formatAskpassCommand, revealHiddenChars } from "./askpass-approval.ts";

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

it("sudo 补上程序名，ssh-add 不重复；每个参数一对引号，引号和反斜杠写成转义", () => {
  expect(formatAskpassCommand("sudo", ["cp", "it's", "a\\b", "$HOME", ""])).toBe("sudo 'cp' 'it\\'s' 'a\\\\b' '$HOME' ''");
  expect(formatAskpassCommand("ssh-add", ["ssh-add", "/k 1"])).toBe("'ssh-add' '/k 1'");
});

it("看不见或冒充空格的字符都写成转义，普通空格、中文、标点和表情不动", () => {
  expect(revealHiddenChars("项目 A，「好」😀")).toBe("项目 A，「好」😀");
  for (const code of [0x00, 0x1b, 0x7f, 0x85, 0xa0, 0xad, 0x34f, 0x200b, 0x202e, 0x2028, 0x2066, 0x2800, 0x3000, 0x3164, 0xfe0f, 0xfeff, 0xe0041]) {
    expect.soft(revealHiddenChars(`a${String.fromCodePoint(code)}b`)).toBe(`a\\u{${code.toString(16)}}b`);
  }
  expect(revealHiddenChars("a\r\n\tb")).toBe("a\\r\\n\\tb");
});
