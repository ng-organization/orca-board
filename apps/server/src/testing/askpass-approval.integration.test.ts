// 密码请求后台：批准、拒绝、密码不合格式、一次批准只喂一次、忙时拒收。密码全是假的，不起 sudo。
import { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import {
  cleanupAskpass, deniedEvents, errorEvents, isWiped, notPending, outcomeEvent, startAskpass, type OpenCommand,
} from "./askpass-test-fixture.ts";

const PASSWORD = "假密码-Pa ss$1";
const PROMPT = "[sudo] 演示用户 的密码：";
const COMMAND: OpenCommand = {
  program: "sudo",
  argv: ["install", "-m", "0644", "发布说明 v2.txt", "/opt/demo/**结论。**后文"],
  cwd: "/work/演示 项目",
  reason: "发版前把说明放到系统目录（只写一个文件），release notes 用。",
  terminalId: "m1:t7",
};
const passwordBytes = (): Buffer => Buffer.from(PASSWORD, "utf8");

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupAskpass();
});

it("标准 1：open → claim → approve，取密码端收到一字不差的字节后断开，发起端收到 approved 且连接还在", async () => {
  const env = await startAskpass();
  const { client: initiator, sessionToken } = await env.open(COMMAND);
  const askpass = await env.claim(sessionToken, PROMPT);
  const pending = await env.service.listPending();
  expect(pending.requests).toEqual([{
    ...COMMAND, requestId: askpass.requestId, prompt: PROMPT, attempt: 1,
    requestedAt: askpass.expiresAt - 60_000, expiresAt: askpass.expiresAt,
  }]);
  const password = passwordBytes();
  expect(await env.service.approve(askpass.requestId, password)).toEqual({ ok: true });
  expect(isWiped(password)).toBe(true);
  expect(await askpass.client.drain()).toEqual([{ password: passwordBytes() }, { closed: true }]);
  expect(await initiator.next()).toEqual(outcomeEvent(askpass.requestId, "approved"));
  expect((await env.service.listPending()).requests).toEqual([]);
  // 发起端没被断开：同一条连接上还能收到下一条请求的结果。
  const again = await env.claim(sessionToken, PROMPT);
  await env.service.reject(again.requestId);
  expect(await initiator.next()).toEqual(outcomeEvent(again.requestId, "rejected"));
});

it("标准 2：批准返回时，写给套接字的每一块内存里也不再有密码（不留副本）", async () => {
  const env = await startAskpass();
  const { sessionToken } = await env.open();
  const askpass = await env.claim(sessionToken);
  const spies = [vi.spyOn(Socket.prototype, "write"), vi.spyOn(Socket.prototype, "end")];
  expect(await env.service.approve(askpass.requestId, passwordBytes())).toEqual({ ok: true });
  const written = spies.flatMap((spy) => spy.mock.calls.map((call): unknown => call[0]));
  const chunks = written.filter((chunk) => chunk instanceof Uint8Array).map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  expect(chunks.reduce((sum, chunk) => sum + chunk.length, 0)).toBeGreaterThanOrEqual(passwordBytes().length);
  expect(chunks.filter((chunk) => chunk.includes(passwordBytes()))).toEqual([]);
  expect(written.filter((chunk) => typeof chunk === "string" && chunk.includes("Pa ss$1"))).toEqual([]);
  expect(await askpass.client.drain()).toEqual([{ password: passwordBytes() }, { closed: true }]);
});

it("标准 2、3：空、超过 1024 字节、含 \\0 \\r \\n 都回 INVALID_PASSWORD 并清零，请求仍挂着，随后 1024 字节的能批准", async () => {
  const env = await startAskpass();
  const { sessionToken } = await env.open();
  const askpass = await env.claim(sessionToken);
  const invalid = ["", "a".repeat(1025), `${"密".repeat(341)}ab`, "Pa\0ss", "Pa\rss", "Pass\n"].map((text) => Buffer.from(text, "utf8"));
  for (const password of invalid) {
    expect(await env.service.approve(askpass.requestId, password)).toEqual({ ok: false, code: "INVALID_PASSWORD" });
    expect(isWiped(password)).toBe(true);
    expect((await env.service.listPending()).requests.map((request) => request.requestId)).toEqual([askpass.requestId]);
  }
  const longest = Buffer.from(`${"密".repeat(341)}a`, "utf8");
  expect(longest.length).toBe(1024);
  const expected = Buffer.from(longest);
  expect(await env.service.approve(askpass.requestId, longest)).toEqual({ ok: true });
  expect(isWiped(longest)).toBe(true);
  expect(await askpass.client.drain()).toEqual([{ password: expected }, { closed: true }]);
});

it("标准 6：拒绝后两端都收到 rejected，请求消失，迟到的批准被拒、清零、没有字节写出", async () => {
  const env = await startAskpass();
  const { client: initiator, sessionToken } = await env.open(COMMAND);
  const askpass = await env.claim(sessionToken);
  expect(await env.service.reject(askpass.requestId)).toEqual({ ok: true });
  expect((await env.service.listPending()).requests).toEqual([]);
  const late = passwordBytes();
  expect(await env.service.approve(askpass.requestId, late)).toEqual(notPending("rejected"));
  expect(isWiped(late)).toBe(true);
  expect(await env.service.reject(askpass.requestId)).toEqual(notPending("rejected"));
  expect(await askpass.client.drain()).toEqual(deniedEvents("rejected"));
  expect(await initiator.next()).toEqual(outcomeEvent(askpass.requestId, "rejected"));
});

it("标准 7：同一会话再 claim 是新请求、新编号、attempt 加 1，旧编号不能再批，必须重新批准", async () => {
  const env = await startAskpass();
  const { client: initiator, sessionToken } = await env.open(COMMAND);
  const first = await env.claim(sessionToken, PROMPT);
  await env.service.approve(first.requestId, passwordBytes());
  await first.client.drain();
  const second = await env.claim(sessionToken, "对不起，请重试。");
  expect(second.requestId).not.toBe(first.requestId);
  expect((await env.service.listPending()).requests).toMatchObject([{ ...COMMAND, requestId: second.requestId, attempt: 2, prompt: "对不起，请重试。" }]);
  const reused = passwordBytes();
  expect(await env.service.approve(first.requestId, reused)).toEqual(notPending("approved"));
  expect(isWiped(reused)).toBe(true);
  expect((await env.service.listPending()).requests).toHaveLength(1);
  const other = Buffer.from("另一个-假密码", "utf8");
  expect(await env.service.approve(second.requestId, other)).toEqual({ ok: true });
  expect(await second.client.drain()).toEqual([{ password: Buffer.from("另一个-假密码", "utf8") }, { closed: true }]);
  expect([await initiator.next(), await initiator.next()]).toEqual([outcomeEvent(first.requestId, "approved"), outcomeEvent(second.requestId, "approved")]);
});

it("标准 7：同一请求同时批准两次，只有一次成功、只写出一份密码，两个 Buffer 都清零", async () => {
  const env = await startAskpass();
  const { sessionToken } = await env.open();
  const askpass = await env.claim(sessionToken);
  const [one, two] = [passwordBytes(), passwordBytes()];
  const results = await Promise.all([env.service.approve(askpass.requestId, one), env.service.approve(askpass.requestId, two)]);
  expect(results).toEqual([{ ok: true }, notPending("approved")]);
  expect([isWiped(one), isWiped(two)]).toEqual([true, true]);
  expect(await askpass.client.drain()).toEqual([{ password: passwordBytes() }, { closed: true }]);
});

it("标准 7：同一会话已有挂着的请求时再 claim 回 BUSY 并断开，原来那条不受影响", async () => {
  const env = await startAskpass();
  const { sessionToken } = await env.open();
  const first = await env.claim(sessionToken);
  const busy = await env.sendClaim(sessionToken);
  expect(await busy.drain()).toEqual(errorEvents("BUSY"));
  expect((await env.service.listPending()).requests.map((request) => request.requestId)).toEqual([first.requestId]);
  expect(await env.service.approve(first.requestId, passwordBytes())).toEqual({ ok: true });
  expect(await first.client.drain()).toEqual([{ password: passwordBytes() }, { closed: true }]);
});

it("标准 7：挂着的请求到 20 条后，别的会话再 claim 也回 BUSY；了结一条后又能登记", async () => {
  const env = await startAskpass();
  const claimed: string[] = [];
  for (let index = 0; index < 20; index += 1) {
    const { sessionToken } = await env.open();
    claimed.push((await env.claim(sessionToken)).requestId);
  }
  const { sessionToken: extra } = await env.open();
  expect(await (await env.sendClaim(extra)).drain()).toEqual(errorEvents("BUSY"));
  expect((await env.service.listPending()).requests).toHaveLength(20);
  await env.service.reject(claimed[0] ?? "");
  const admitted = await env.claim(extra);
  expect((await env.service.listPending()).requests.map((request) => request.requestId)).toContain(admitted.requestId);
});
