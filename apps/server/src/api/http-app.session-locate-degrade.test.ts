// #1035 验收测试：找对话文件失败时降级，不报内部错误（第 1、2、4 条的后台部分）。
// 只测外面看得到的行为：经 createHttpApp 发 HTTP 请求得到的状态码、错误码、retryable 与载荷，发话是否真发到终端，日志记了什么级别的记录。
// 新增的可重试错误码还没定名：只按 HTTP 503、retryable === true、不是 INTERNAL_ERROR、（第 4 条）不是 MACHINE_UNREACHABLE 断言，
// 中英文提示按契约约定的 errors.message.<小写错误码> 词条查。
// 「列进程失败」由假的 LocalProcessProbe.listProcesses() 模拟，抛出的错误与 Node execFile 跑外部命令超时被杀 / 异常退出时同形（见夹具）。
import { enMessages, zhCnMessages } from "@orca-board/i18n";
import { afterEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import {
  KNOWN_REPLY_MARK, LOCAL_AGENT, REMOTE_AGENT, createDegradeHarness,
  type CommandFailure, type DegradeHarness, type HttpReply, type RuntimeSpec,
} from "../testing/session-locate-degrade-test-fixture.ts";

const FAILURES: readonly CommandFailure[] = ["timeout", "exit"];
const opened: DegradeHarness[] = [];

function open(spec: RuntimeSpec): DegradeHarness {
  const harness = createDegradeHarness(spec);
  opened.push(harness);
  return harness;
}

afterEach(() => {
  for (const harness of opened.splice(0)) harness.close();
});

function expectRetryableNotInternal(reply: HttpReply): void {
  expect({ status: reply.status, retryable: reply.retryable }).toEqual({ status: 503, retryable: true });
  expect(reply.code).not.toBeNull();
  expect(reply.code).not.toBe("INTERNAL_ERROR");
}

function warnCount(harness: DegradeHarness): number {
  return harness.logs.filter((log) => log.level === "warn").length;
}

it.each(FAILURES)("#1035 第 1 条：列进程失败（%s）而库里已存当前会话时，读首屏返回 200 和这条会话的正确内容", async (failure) => {
  const h = open({ agentId: LOCAL_AGENT, status: "idle" });
  h.seedKnownSession();
  h.control.failure = failure;
  const reply = await h.getConversation();
  expect({ status: reply.status, code: reply.code }).toEqual({ status: 200, code: null });
  expect(reply.text).toContain(KNOWN_REPLY_MARK);
});

it("#1035 第 1 条：先正常读到过一次会话，之后列进程超时，再读首屏仍返回 200 和正确内容", async () => {
  const h = open({ agentId: LOCAL_AGENT, status: "idle" });
  const first = await h.getConversation();
  expect(first.status).toBe(200);
  expect(first.text).toContain(KNOWN_REPLY_MARK);
  h.control.failure = "timeout";
  const second = await h.getConversation();
  expect({ status: second.status, code: second.code }).toEqual({ status: 200, code: null });
  expect(second.text).toContain(KNOWN_REPLY_MARK);
});

it.each(FAILURES)("#1035 第 1 条：列进程失败（%s）且没有已知会话时，读首屏返回可重试的 503（不是 500 INTERNAL_ERROR），恢复后再读得到 200", async (failure) => {
  const h = open({ agentId: LOCAL_AGENT, status: "idle" });
  h.control.failure = failure;
  const degraded = await h.getConversation();
  expectRetryableNotInternal(degraded);
  expect(degraded.status).not.toBe(500);
  expect(degraded.text).not.toContain(KNOWN_REPLY_MARK);
  h.control.failure = null;
  const recovered = await h.getConversation();
  expect(recovered.status).toBe(200);
  expect(recovered.text).toContain(KNOWN_REPLY_MARK);
});

it.each(FAILURES)("#1035 第 2 条：列进程失败（%s）时发话成功（库里有旧会话也不误判会话已消失），真发到终端，并记一条降级警告", async (failure) => {
  const h = open({ agentId: LOCAL_AGENT, status: "idle" });
  h.seedKnownSession();
  h.control.failure = failure;
  const warnsBefore = warnCount(h);
  const reply = await h.postMessage({ expectedStatus: "idle", text: "hello from #1035" });
  expect({ status: reply.status, code: reply.code }).toEqual({ status: 200, code: null });
  expect(reply.text).toMatch(/"deliveryState":"(?:delivered|queued)"/u);
  expect(h.sendToTerminal).toHaveBeenCalledTimes(1);
  expect(h.sendToTerminal.mock.calls[0]?.[0]).toMatchObject({ terminal: "t1", text: "hello from #1035" });
  expect(warnCount(h) - warnsBefore).toBeGreaterThanOrEqual(1);
});

it("#1035 第 2 条：列进程超时、库里没有任何会话时发话也成功，真发到终端，并记一条降级警告", async () => {
  const h = open({ agentId: LOCAL_AGENT, status: "working" });
  h.control.failure = "timeout";
  const reply = await h.postMessage({ expectedStatus: "working", text: "queued while ps is slow" });
  expect({ status: reply.status, code: reply.code }).toEqual({ status: 200, code: null });
  expect(h.sendToTerminal).toHaveBeenCalledTimes(1);
  expect(warnCount(h)).toBeGreaterThanOrEqual(1);
});

it("#1035 第 2 条：列进程超时时按状态拦发话照旧——在等你（waiting）的 AI 仍回 409 AGENT_STATUS_NOT_SENDABLE，不发到终端", async () => {
  const h = open({ agentId: LOCAL_AGENT, status: "waiting" });
  h.seedKnownSession();
  h.control.failure = "timeout";
  const reply = await h.postMessage({ expectedStatus: "idle", text: "should be blocked" });
  expect({ status: reply.status, code: reply.code }).toEqual({ status: 409, code: "AGENT_STATUS_NOT_SENDABLE" });
  expect(h.sendToTerminal).not.toHaveBeenCalled();
});

async function readRemoteTimedOut(): Promise<HttpReply> {
  const h = open({ agentId: REMOTE_AGENT, status: "idle", machineConnected: true });
  h.execOnMachine.mockResolvedValue(fakeHcExecResult({ timedOut: true, code: null }));
  const reply = await h.getConversation();
  expect(h.execOnMachine).toHaveBeenCalled();
  return reply;
}

it("#1035 第 4 条：另一台电脑断开时读首屏仍回 503 MACHINE_UNREACHABLE（可重试）", async () => {
  const h = open({ agentId: REMOTE_AGENT, status: "idle", machineConnected: false });
  const reply = await h.getConversation();
  expect({ status: reply.status, code: reply.code, retryable: reply.retryable }).toEqual({ status: 503, code: "MACHINE_UNREACHABLE", retryable: true });
});

it("#1035 第 4 条：另一台电脑上执行超时时读首屏回可重试的 503，错误码和「连接断开」的 MACHINE_UNREACHABLE 不同", async () => {
  const reply = await readRemoteTimedOut();
  expectRetryableNotInternal(reply);
  expect(reply.code).not.toBe("MACHINE_UNREACHABLE");
});

function lookupErrorMessage(dict: object, code: string): unknown {
  return Reflect.get(dict, `errors.message.${code.toLowerCase()}`);
}

it("#1035 第 4 条：另一台电脑执行超时的错误码有中英文提示，说的是「忙 / 正在重试」，不混成「不可达 / 连不上」，用「对应电脑」不用「那台电脑」", async () => {
  const reply = await readRemoteTimedOut();
  const code = reply.code ?? "";
  expect(code).not.toBe("MACHINE_UNREACHABLE");
  const zh = lookupErrorMessage(zhCnMessages, code);
  const en = lookupErrorMessage(enMessages, code);
  expect(typeof zh).toBe("string");
  expect(typeof en).toBe("string");
  const zhText = String(zh);
  const enText = String(en);
  expect(zhText).not.toBe(String(lookupErrorMessage(zhCnMessages, "MACHINE_UNREACHABLE")));
  expect(enText).not.toBe(String(lookupErrorMessage(enMessages, "MACHINE_UNREACHABLE")));
  expect(zhText).toMatch(/忙|正在重试/u);
  expect(zhText).not.toMatch(/不可达|连不上|那台电脑/u);
  expect(enText).toMatch(/busy|retrying/iu);
  expect(enText).not.toMatch(/unreachable|not reachable|can(?:no|')t reach|can(?:no|')t connect|disconnected/iu);
});
