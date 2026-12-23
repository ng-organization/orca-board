// @vitest-environment happy-dom
// 密码审批卡（AskpassApprovalHost）提交这一半：验收标准第 4、5、6、7 条里密码怎么交、怎么清。密码是假的。
import { cleanup, render } from "@testing-library/react";
import { useState, type ReactElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  SERVER_START, advance, cardButton, mountAskpass, passwordInput, queryCard, reactHoldsText, screenTexts, serverTimeAfter, typePassword,
  startDeviceClock, type AskpassRequest,
} from "../testing/conversation/askpass-approval-test-fixture.tsx";

const APPROVE = "批准执行";
const REJECT = "拒绝";
const PASSWORD = "假密码-Pa ss$1";

function request(requestId: string): AskpassRequest {
  return {
    requestId, program: "ssh-add", argv: ["ssh-add", "/srv/demo/keys/发版 签名"], cwd: "/srv/demo", reason: "给发版包签名，用一次就锁回去。",
    terminalLabel: null, prompt: "Enter passphrase:", attempt: 1, requestedAt: SERVER_START, expiresAt: serverTimeAfter(60_000),
  };
}
const [A, B] = [request("req-a"), request("req-b")];

async function submit(): Promise<void> {
  typePassword(PASSWORD);
  cardButton(APPROVE).click();
  await advance(0);
}

beforeEach(() => { startDeviceClock(); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("验收 4：密码为空时批准不可用；提交中再点、再填再点都不会提交第二次", async () => {
  const mounted = mountAskpass({ requests: [A] });
  expect(cardButton(APPROVE).disabled, "空密码").toBe(true);
  typePassword(PASSWORD);
  const approve = cardButton(APPROVE);
  expect(approve.disabled, "填了密码").toBe(false);
  approve.click();
  approve.click();
  await advance(0);
  typePassword(PASSWORD);
  approve.click();
  await advance(0);
  expect(mounted.approvals.map((call) => call.requestId)).toEqual(["req-a"]);
});

it.each(["成功", "失败", "抛错"] as const)("验收 5：点批准后输入框当场清空，不等结果；%s 了结后交出去的每个字节都是 0", async (ending) => {
  const mounted = mountAskpass({ requests: [A] });
  typePassword(PASSWORD);
  const input = passwordInput();
  cardButton(APPROVE).click();
  await advance(0);
  const call = mounted.approvals[0];
  if (call === undefined) throw new Error("onApprove 没有被调用");
  expect(input.value, "还没有结果，输入框已空").toBe("");
  expect(call.requestId).toBe("req-a");
  expect(call.password).toBeInstanceOf(Uint8Array);
  expect(call.receivedText).toBe(PASSWORD);
  expect(new TextDecoder().decode(call.password), "了结之前不能先清零，不然发出去的是空的").toBe(PASSWORD);
  if (ending === "抛错") await call.throwError();
  else await call.settle(ending === "成功" ? { ok: true } : { ok: false, reason: "network" });
  expect(call.password.byteLength).toBeGreaterThan(0);
  expect(call.password.every((byte) => byte === 0), "每个字节都是 0").toBe(true);
});

function ControlledInput(): ReactElement {
  const [value, setValue] = useState(PASSWORD);
  return <input aria-label="control" value={value} onChange={(event) => { setValue(event.target.value); }} />;
}

it("验收 5：密码不进 React 状态，也不写进页面的 HTML（填着时、提交中、了结后都查）", async () => {
  const control = render(<ControlledInput />);
  expect(reactHoldsText(control.container, PASSWORD), "自检：受控输入框要能被查出来").toBe(true);
  control.unmount();

  const mounted = mountAskpass({ requests: [A] });
  const leaks = (): readonly boolean[] => [reactHoldsText(mounted.container, PASSWORD), document.documentElement.outerHTML.includes(PASSWORD)];
  typePassword(PASSWORD);
  await advance(0);
  expect(passwordInput().value).toBe(PASSWORD);
  expect(leaks(), "填着时").toEqual([false, false]);
  cardButton(APPROVE).click();
  await advance(0);
  expect(leaks(), "提交中").toEqual([false, false]);
  await mounted.approvals[0]?.settle({ ok: false, reason: "invalid_password" });
  expect(leaks(), "了结后").toEqual([false, false]);
});

it("验收 6：不填密码就能拒绝；填了再拒绝，输入框也清空，密码不交出去", async () => {
  const mounted = mountAskpass({ requests: [A] });
  cardButton(REJECT).click();
  await advance(0);
  expect(mounted.rejections.map((call) => call.requestId)).toEqual(["req-a"]);
  await mounted.rejections[0]?.settle({ ok: true });

  mounted.update({ requests: [B] });
  typePassword(PASSWORD);
  const input = passwordInput();
  cardButton(REJECT).click();
  await advance(0);
  expect(mounted.rejections.map((call) => call.requestId)).toEqual(["req-a", "req-b"]);
  expect(input.value).toBe("");
  expect(mounted.approvals).toHaveLength(0);
});

it("验收 7：换到下一条时不带过去上一条的输入；请求没了卡片收起，输入框清空", async () => {
  const mounted = mountAskpass({ requests: [A, B] });
  typePassword(PASSWORD);
  const first = passwordInput();
  mounted.update({ requests: [B] });
  await advance(0);
  expect([first.value, passwordInput().value]).toEqual(["", ""]);
  expect(cardButton(APPROVE).disabled).toBe(true);

  typePassword(PASSWORD);
  const second = passwordInput();
  mounted.update({ requests: [] });
  await advance(1_000);
  expect(queryCard()).toBeNull();
  expect(second.value).toBe("");
});

it("验收 5、7：提交中请求没了，了结后照样清零；上一条迟到的失败不写到下一条的卡上，下一条照常能提交", async () => {
  const mounted = mountAskpass({ requests: [A, B] });
  await submit();
  mounted.update({ requests: [B] });
  await advance(0);
  await mounted.approvals[0]?.settle({ ok: false, reason: "expired" });
  expect(mounted.approvals[0]?.password.every((byte) => byte === 0)).toBe(true);
  expect(screenTexts().join("\n")).not.toContain("过期");
  await submit();
  expect(mounted.approvals.map((call) => call.requestId)).toEqual(["req-a", "req-b"]);
});
