// 一条连接只说一句话：open 或 claim 之后再发任何东西，都回 BAD_MESSAGE、断开、作废挂着的请求。
import { afterEach, expect, it } from "vitest";
import {
  PASSWORD_FRAME, PLAIN_COMMAND, cleanupAskpass, controlFrame, deniedEvents, encodeFrame, errorEvents, notPending, outcomeEvent, startAskpass,
} from "../testing/askpass-test-fixture.ts";

const EXTRA_FRAMES: readonly (readonly [string, Buffer])[] = [
  ["又一条 open", controlFrame({ v: 1, type: "open", ...PLAIN_COMMAND })],
  ["又一条 claim", controlFrame({ v: 1, type: "claim", sessionToken: "0".repeat(64), prompt: "Password:" })],
  ["密码帧", encodeFrame(PASSWORD_FRAME, Buffer.from("假密码-Pa ss$1", "utf8"))],
];

afterEach(cleanupAskpass);

it.each(EXTRA_FRAMES)("发起端 open 以后又发%s：回 BAD_MESSAGE，挂着的请求作废", async (...[, frame]) => {
  const env = await startAskpass();
  const { client: initiator, sessionToken } = await env.open();
  const askpass = await env.claim(sessionToken);
  initiator.socket.write(frame);
  expect(await initiator.drain()).toEqual(errorEvents("BAD_MESSAGE"));
  expect(await askpass.client.drain()).toEqual(deniedEvents("cancelled"));
  expect((await env.service.listPending()).requests).toEqual([]);
  expect(await env.service.approve(askpass.requestId, Buffer.from("假密码", "utf8"))).toEqual(notPending("cancelled"));
});

it.each(EXTRA_FRAMES)("取密码端 claim 以后又发%s：回 BAD_MESSAGE，请求作废，发起端收到 cancelled", async (...[, frame]) => {
  const env = await startAskpass();
  const { client: initiator, sessionToken } = await env.open();
  const askpass = await env.claim(sessionToken);
  askpass.client.socket.write(frame);
  expect(await askpass.client.drain()).toEqual(errorEvents("BAD_MESSAGE"));
  expect(await initiator.next()).toEqual(outcomeEvent(askpass.requestId, "cancelled"));
  expect((await env.service.listPending()).requests).toEqual([]);
});
