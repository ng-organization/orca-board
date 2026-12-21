// #1081 验收测试（接口部分）：第 1 条「找对话文件连续失败时照常送出，但接口不再把它当成普通可核对的送达」，第 2 条「按消息编号去重」。
// 经 createHttpApp 进程内请求，复用 #1035 的夹具 session-locate-degrade-test-fixture.ts：会话定位、对话服务、发话服务都是真的，
// 只有本机进程探测器（可切成列进程超时 / 异常退出）、发话通道 sendToTerminal（记下终端真正收到的每一次）和看板状态是假的。
//
// 第 1 条不认新字段名：同一个 AI 在能正常找到对话文件时发一条话作为对照，找对话文件失败时的返回（去掉 messageId、sentAt 这类每次都变的值）
// 必须和对照不同——只回一个和平常一样的 deliveryState（delivered / queued）算没做到。
//
// 第 2 条的消息编号（幂等键）约定：看板在请求体里带 messageId，格式同返回里的 messageId（msg:<字母数字>），重发时带同一个值；
// 为了兼容别的命名，测试依次试 请求体 messageId → clientMessageId → idempotencyKey → 只放请求头 Idempotency-Key（四种都同时带这个请求头），
// 第一个不被当成格式错误（400）拒掉的写法，就用它重发第二次。
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import {
  LOCAL_AGENT, createDegradeHarness,
  type CommandFailure, type DegradeHarness, type HttpReply,
} from "./session-locate-degrade-test-fixture.ts";

const FAILURES: readonly CommandFailure[] = ["timeout", "exit"];
const opened: DegradeHarness[] = [];

function open(): DegradeHarness {
  const harness = createDegradeHarness({ agentId: LOCAL_AGENT, status: "idle" });
  opened.push(harness);
  return harness;
}

afterEach(() => {
  for (const harness of opened.splice(0)) harness.close();
});

const SendReplySchema = z.record(z.string(), z.unknown());
const VOLATILE_FIELDS: ReadonlySet<string> = new Set(["messageId", "sentAt"]);

/** 去掉每次都会变的值，留下「这一条怎么送、送达能不能核对」的部分。 */
function stableSendResult(reply: HttpReply): Readonly<Record<string, unknown>> {
  return Object.fromEntries(Object.entries(parseJson(reply.text, SendReplySchema)).filter(([field]) => !VOLATILE_FIELDS.has(field)));
}

function terminalTexts(harness: DegradeHarness): readonly string[] {
  return harness.sendToTerminal.mock.calls.map(([params]) => params.text);
}

it.each(FAILURES)("#1081 第 1 条（接口）：列进程连续失败（%s）时连发两条话，都照常送到终端、返回 200 不报内部错误，但返回和能正常核对送达时不同（不再当成普通的已送达 / 排队中）", async (failure) => {
  const normal = open();
  normal.seedKnownSession();
  const baseline = await normal.postMessage({ expectedStatus: "idle", text: "baseline while locate works" });
  expect({ status: baseline.status, code: baseline.code }).toEqual({ status: 200, code: null });
  const h = open();
  h.seedKnownSession();
  h.control.failure = failure;
  const texts = ["first while locate fails", "second while locate fails"];
  for (const text of texts) {
    const reply = await h.postMessage({ expectedStatus: "idle", text });
    expect({ status: reply.status, code: reply.code }).toEqual({ status: 200, code: null });
    expect(reply.text).not.toContain("INTERNAL_ERROR");
    expect(stableSendResult(reply), "找对话文件失败时的返回应和能正常核对时不同（标明这一条送达核对不了）").not.toEqual(stableSendResult(baseline));
  }
  expect(terminalTexts(h)).toEqual(texts);
});

const MESSAGE_KEY = "msg:1081dedupe0000aa";
const KEY_HEADERS: Readonly<Record<string, string>> = { "idempotency-key": MESSAGE_KEY };
const KEY_CONVENTIONS: readonly (Readonly<Record<string, string>>)[] = [
  { messageId: MESSAGE_KEY },
  { clientMessageId: MESSAGE_KEY },
  { idempotencyKey: MESSAGE_KEY },
  {},
];

interface AcceptedSend {
  readonly keyFields: Readonly<Record<string, string>>;
  readonly reply: HttpReply;
}

/** 依次试各种带消息编号的写法，返回第一个没被当成格式错误拒掉的写法和它的回包。 */
async function firstAcceptedSend(h: DegradeHarness, text: string): Promise<AcceptedSend> {
  for (const keyFields of KEY_CONVENTIONS) {
    const reply = await h.postMessage({ expectedStatus: "idle", text, ...keyFields }, KEY_HEADERS);
    if (reply.status !== 400) return { keyFields, reply };
    expect(h.sendToTerminal).not.toHaveBeenCalled();
  }
  throw new Error("no message-id convention was accepted by POST /messages");
}

function outcomeOf(reply: HttpReply): Readonly<Record<string, unknown>> {
  const body = parseJson(reply.text, SendReplySchema);
  return { status: reply.status, messageId: body["messageId"], deliveryState: body["deliveryState"] };
}

it("#1081 第 2 条（去重）：同一条消息带同一个消息编号重复调用发送接口（第一次其实已送到终端、回包丢了），终端只收到 1 次，两次返回一致的成功结果", async () => {
  const h = open();
  h.seedKnownSession();
  const text = "dedupe me exactly once";
  const first = await firstAcceptedSend(h, text);
  expect({ status: first.reply.status, code: first.reply.code }).toEqual({ status: 200, code: null });
  expect(terminalTexts(h)).toEqual([text]);
  const again = await h.postMessage({ expectedStatus: "idle", text, ...first.keyFields }, KEY_HEADERS);
  expect({ status: again.status, code: again.code }).toEqual({ status: 200, code: null });
  expect(terminalTexts(h)).toEqual([text]);
  expect(outcomeOf(again)).toEqual(outcomeOf(first.reply));
});

it("#1081 第 2 条（去重按消息编号）：两条文字一样但消息编号不同的话是两条话，终端收到 2 次", async () => {
  const h = open();
  h.seedKnownSession();
  const text = "same words, two messages";
  const first = await firstAcceptedSend(h, text);
  expect(first.reply.status).toBe(200);
  const otherKey = "msg:1081dedupe0000bb";
  const otherFields = Object.fromEntries(Object.keys(first.keyFields).map((field) => [field, otherKey]));
  const second = await h.postMessage({ expectedStatus: "idle", text, ...otherFields }, { "idempotency-key": otherKey });
  expect({ status: second.status, code: second.code }).toEqual({ status: 200, code: null });
  expect(terminalTexts(h)).toEqual([text, text]);
});
