// 密码请求后台：日志、变化通知、磁盘上都不出现密码、命令、目录、用途、提示语和会话编号。
import { readdirSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  CONTROL_FRAME, FAKE_CLOCK, TTL_MS, cleanupAskpass, encodeFrame, loadAskpassModules, startAskpass, type AskpassEnv, type OpenCommand,
} from "./askpass-test-fixture.ts";

const PASSWORD = "假密码-Pa ss$1";
const PROMPT = "提示语-canary-prompt";
const COMMAND: OpenCommand = {
  program: "sudo", argv: ["canary-argv", "参数-canary"], cwd: "/work/canary-cwd", reason: "用途-canary-reason", terminalId: "m1:t7",
};
const passwordBytes = (): Buffer => Buffer.from(PASSWORD, "utf8");

beforeAll(loadAskpassModules);
beforeEach(() => { vi.useFakeTimers({ toFake: [...FAKE_CLOCK] }); });
afterEach(async () => {
  await cleanupAskpass();
  vi.useRealTimers();
});

async function sendGarbage(env: AskpassEnv): Promise<void> {
  // 解析失败的报错原文会带上开头几个字，最容易顺手记进日志。
  const notJson = await env.connect();
  notJson.socket.write(encodeFrame(CONTROL_FRAME, Buffer.from("canary-argv 不是 JSON", "utf8")));
  await notJson.drain();
  const badShape = await env.connect();
  badShape.send({ v: 1, type: "open", ...COMMAND, program: "canary-argv" });
  await badShape.drain();
  await (await env.sendClaim("canary-token", PROMPT)).drain();
}

/** 四种了结各走一遍，加上密码不合格式、迟到、忙和乱发的内容；返回四个编号和会话编号。 */
async function runEveryPath(env: AskpassEnv): Promise<{ readonly sessionToken: string; readonly requestIds: readonly string[] }> {
  const { client: initiator, sessionToken } = await env.open(COMMAND);
  const approved = await env.claim(sessionToken, PROMPT);
  await env.service.approve(approved.requestId, Buffer.from(`${PASSWORD}\n`, "utf8"));
  await (await env.sendClaim(sessionToken, PROMPT)).drain();
  await env.service.approve(approved.requestId, passwordBytes());
  const rejected = await env.claim(sessionToken, PROMPT);
  await env.service.reject(rejected.requestId);
  await env.service.approve(rejected.requestId, passwordBytes());
  const expired = await env.claim(sessionToken, PROMPT);
  await vi.advanceTimersByTimeAsync(TTL_MS);
  const cancelled = await env.claim(sessionToken, PROMPT);
  initiator.socket.destroy();
  await env.changed(cancelled.requestId, "cancelled");
  await sendGarbage(env);
  return { sessionToken, requestIds: [approved, rejected, expired, cancelled].map((claim) => claim.requestId) };
}

it("标准 9：onChanged 只带编号、种类和条数，登记和四种了结各报一次", async () => {
  const env = await startAskpass();
  const { requestIds } = await runEveryPath(env);
  const outcomes = ["approved", "rejected", "expired", "cancelled"];
  expect(env.changes).toEqual(requestIds.flatMap((requestId, index) => [
    { changeKind: "registered", requestId, pendingCount: 1 },
    { changeKind: outcomes[index], requestId, pendingCount: 0 },
  ]));
});

it("标准 9：把每条路都走一遍，日志里没有密码（任何编码）、命令、目录、用途、提示语、会话编号，磁盘上只有套接字", async () => {
  const env = await startAskpass();
  const { sessionToken } = await runEveryPath(env);
  const bytes = passwordBytes();
  const secrets = [
    PASSWORD, "假密码", "Pa ss$1", bytes.toString("hex"), bytes.toString("base64"), [...bytes].join(","),
    [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join(" "), sessionToken, "canary",
  ];
  const leaked = env.logs.filter((line) => secrets.some((secret) => line.includes(secret)));
  expect(leaked).toEqual([]);
  expect(readdirSync(env.stateDir, { recursive: true, encoding: "utf8" }).sort()).toEqual(["askpass", "askpass/askpass.sock"]);
});
