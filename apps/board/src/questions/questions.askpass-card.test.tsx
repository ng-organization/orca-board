// @vitest-environment happy-dom
// 密码审批卡（AskpassApprovalHost）显示这一半：验收标准第 1、2、7、8、9、12 条里不需要真排版的部分。
// 排版、触屏、键盘遮挡、焦点、回车在 apps/server/src/testing/board-askpass-card.e2e.test.ts 用真浏览器测。
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  SERVER_START, advance, card, cardButton, cardText, mountAskpass, passwordInput, queryCard, screenTexts, serverTimeAfter,
  typePassword, startDeviceClock, type AskpassFailureReason, type AskpassRequest,
} from "../testing/questions/askpass-approval-test-fixture.tsx";

const APPROVE = "批准执行";
const PASSWORD = "假密码-Pa ss$1";
const REASON = "安装构建工具（Xcode CLI），然后重启「构建服务」；只影响本机，不碰 production 环境。";
const FIVE_MINUTES = 5 * 60_000;

function request(overrides: Partial<AskpassRequest> = {}): AskpassRequest {
  return {
    requestId: "req-a", program: "sudo", argv: ["installer", "-pkg", "/srv/demo/安装 包.pkg", "-target", "/"],
    cwd: "/srv/demo/项目 A", reason: REASON, terminalLabel: "claude-构建", prompt: "Password:", attempt: 1,
    requestedAt: SERVER_START, expiresAt: serverTimeAfter(41_000), ...overrides,
  };
}

/** 数字单独出现（前后不接别的数字）。 */
const standalone = (value: number): RegExp => new RegExp(`(?<!\\d)${String(value)}(?!\\d)`, "u");

beforeEach(() => { startDeviceClock(); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("验收 1：卡上有完整命令、工作目录、用途、终端和剩余秒数；一次只显示等得最久的那条，并写明后面还有几个", () => {
  const later = Array.from(Array(7).keys(), (i) => request({ requestId: `req-later-${String(i)}`, argv: ["later-command"], reason: "后来的请求" }));
  mountAskpass({ requests: [request(), ...later] });
  const text = cardText();
  for (const part of ["sudo", "installer", "-pkg", "/srv/demo/安装 包.pkg", "-target", "/srv/demo/项目 A", REASON, "claude-构建"]) {
    expect.soft(text, `卡上看得到「${part}」`).toContain(part);
  }
  expect.soft(text, "剩余秒数").toMatch(standalone(41));
  expect.soft(text, "后面还有 7 个").toMatch(standalone(7));
  expect.soft(text, "后面的请求不提前露出来").not.toContain("later-command");
  expect(document.querySelectorAll('input[type="password"]'), "一次只有一张卡").toHaveLength(1);
});

it("验收 1：没有终端名时不留 null 之类的字样；没有请求时什么都不弹", async () => {
  const mounted = mountAskpass({ requests: [request({ terminalLabel: null })] });
  expect(cardText()).not.toMatch(/null|undefined/u);
  mounted.update({ requests: [] });
  await advance(1_000);
  expect(queryCard()).toBeNull();
});

it("验收 1：英文界面里卡片自己的文字全是英文", () => {
  mountAskpass({
    locale: "en",
    requests: [request({ argv: ["true"], cwd: "/srv/demo", reason: "Restart the build agent", terminalLabel: "claude-build", attempt: 2 })],
  });
  expect(cardText()).toContain("Restart the build agent");
  expect(cardText()).not.toMatch(/\p{Script=Han}/u);
});

it("验收 1、2：sudo 的参数里没有程序名，卡上补成 sudo 加参数；ssh-add、ssh-keygen 的第一个参数就是程序名，不重复显示", () => {
  mountAskpass({ requests: [request()] });
  expect(cardText()).toMatch(/sudo["'\s]*installer/u);
  for (const program of ["ssh-add", "ssh-keygen"] as const) {
    cleanup();
    mountAskpass({ requests: [request({ program, argv: [program, "-t", "/srv/demo/keys/发版 签名"] })] });
    expect.soft(cardText(), `${program} 显示出来`).toMatch(new RegExp(`${program}["'\\s]*-t`, "u"));
    expect.soft(cardText(), `${program} 不连着显示两遍`).not.toMatch(new RegExp(`${program}["'\\s]*${program}`, "u"));
    expect.soft(cardText(), "不是 sudo 命令就不写 sudo").not.toContain("sudo");
  }
});

it("验收 2：每个参数各自加引号；换行、控制字符、零宽字符、改文字方向的字符都显示成看得见的转义", () => {
  mountAskpass({ requests: [request({ argv: ["install", "/srv/My Disk/说明 文档.txt", "a\nb", "\u001b[2K\u0007", "x\u200by", "safe\u202egpj.sh", "\u2066z\ufeff"] })] });
  const text = cardText();
  expect.soft(text, "普通参数也加引号").toMatch(/(["'])install\1/u);
  expect.soft(text, "带空格的参数整个在一对引号里").toMatch(/(["'])\/srv\/My Disk\/说明 文档\.txt\1/u);
  expect.soft(text, "换行写成转义").toMatch(/a\\(?:n|x0a|u\{?0*a\}?)b/iu);
  for (const code of ["1b", "200b", "202e", "2066", "feff"]) {
    expect.soft(text, `U+${code.toUpperCase()} 写成看得见的转义`).toMatch(new RegExp(`(?:\\\\u\\{?0*|\\\\x|U\\+0*)${code}`, "iu"));
  }
  const raw = Array.from(text).filter((char) => /[\p{Cf}\u2028\u2029]/u.test(char) || (/\p{Cc}/u.test(char) && !/[\n\t]/u.test(char)));
  expect(raw.map((char) => char.codePointAt(0)?.toString(16)), "卡上没有原样的控制、零宽、方向字符").toEqual([]);
});

it("验收 2：内容不同的命令显示出来一定不同（参数边界、引号、字面反斜杠都不会混）", () => {
  const commands: readonly (readonly string[])[] = [
    ["a b"], ["a", "b"], ["a' 'b"], ['a" "b'], ["a\\' \\'b"], ["", "a", "b"], ["a", "b", ""],
    ["a\nb"], ["a\\nb"], ["a\\\\nb"], ["a\rb"], ["a\tb"], ["a  b"], ["a\u00a0b"], ["a\u3000b"],
    ["\u202e"], ["\\u202e"], ["\\u{202e}"], ["U+202E"], ["\u200b"], ["\u200c"], ["\u200d"], ["\\x1b"], ["\u001b"],
  ];
  const shown = commands.map((argv) => {
    mountAskpass({ requests: [request({ argv })] });
    const text = cardText();
    cleanup();
    return text;
  });
  const clashes = shown.flatMap((text, i) => shown.slice(0, i).flatMap((other, j) => (other === text ? [[commands[j], commands[i]]] : [])));
  expect(clashes, "这几对命令显示得一模一样").toEqual([]);
});

it("验收 7：设备时间快或慢五分钟，剩余秒数都按后台时间算；同一份数据重画不会重新计时，新数据按新的后台时间对表", async () => {
  for (const skewMs of [FIVE_MINUTES, -FIVE_MINUTES]) {
    startDeviceClock(skewMs);
    const mounted = mountAskpass({ requests: [request()] });
    expect.soft(cardText(), `设备差 ${String(skewMs)} 毫秒，刚弹出`).toMatch(standalone(41));
    await advance(10_000);
    expect.soft(cardText(), "过了 10 秒").toMatch(standalone(31));
    mounted.update({ requests: [request()] });
    expect.soft(cardText(), "同一份数据重画").toMatch(standalone(31));
    mounted.update({ requests: [request()], serverTime: serverTimeAfter(15_000) });
    await advance(0);
    expect.soft(cardText(), "后台说已经过了 15 秒").toMatch(standalone(26));
    cleanup();
    vi.useRealTimers();
  }
  expect.hasAssertions();
});

it("验收 7：倒计时到 0 时输入和批准都停用，写明已过期，点批准也不提交", async () => {
  const mounted = mountAskpass({ requests: [request()] });
  typePassword(PASSWORD);
  const [input, approve] = [passwordInput(), cardButton(APPROVE)];
  expect(cardText()).not.toContain("过期");
  await advance(42_000);
  expect(cardText()).toContain("过期");
  expect(input.disabled, "输入停用").toBe(true);
  expect(approve.disabled, "批准停用").toBe(true);
  approve.click();
  await advance(0);
  expect(mounted.approvals).toHaveLength(0);
});

it("验收 8：第二次要密码时写明上次输入的密码不对，第一次不写", () => {
  const wrong = /密码(?:不对|不正确|错误|有误)/u;
  const mounted = mountAskpass({ requests: [request()] });
  expect(cardText()).not.toMatch(wrong);
  mounted.update({ requests: [request({ requestId: "req-b", attempt: 2 })] });
  expect(cardText()).toMatch(wrong);
});

const REASONS: readonly (readonly [AskpassFailureReason, RegExp])[] = [
  ["expired", /过期/u], ["cancelled", /取消/u], ["rejected", /拒绝/u], ["approved", /批准/u],
  ["unknown", /\p{Script=Han}/u], ["invalid_password", /密码/u], ["network", /连不上|连接|断开|网络/u],
];

it.each(REASONS)("验收 9：提交没成（%s）时按原因写明，不露英文原因码", async (reason, expected) => {
  const mounted = mountAskpass({ requests: [request()] });
  const before = new Set(screenTexts());
  typePassword(PASSWORD);
  cardButton(APPROVE).click();
  await advance(0);
  await mounted.approvals[0]?.settle({ ok: false, reason });
  const added = screenTexts().filter((text) => !before.has(text) && !standalone(41).test(text)).join("\n");
  expect(added).toMatch(expected);
  expect(added).not.toContain(reason);
  // 连不上时不知道送没送到：可以叫人别重复提交，不能叫人再提交一次。
  const urged = /(?<!(?:不要|别|勿|无需|不必|不用)[^，。；]{0,4})(?:重试|再试|重新提交|再次提交|再提交)/u.test(added);
  expect(reason === "network" && urged, `连不上时叫人重复提交了：${added}`).toBe(false);
});

it("验收 12：卡片是带标题的对话框；倒计时走动时，读屏会自动念的区域内容不变", async () => {
  mountAskpass({ requests: [request()] });
  const labelledBy = (card().getAttribute("aria-labelledby") ?? "").split(/\s+/u).map((id) => document.getElementById(id)?.textContent ?? "").join("");
  expect(`${labelledBy}${card().getAttribute("aria-label") ?? ""}`.trim(), "对话框有标题").not.toBe("");
  const live = (): readonly string[] =>
    [...document.querySelectorAll('[aria-live]:not([aria-live="off"]), [role="status"], [role="alert"], [role="log"], output')].map((el) => el.textContent);
  const before = live();
  const shown = cardText();
  await advance(3_000);
  expect(cardText(), "倒计时确实在走").not.toBe(shown);
  expect(live()).toEqual(before);
});
