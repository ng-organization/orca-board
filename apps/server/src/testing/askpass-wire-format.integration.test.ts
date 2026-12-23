// 密码请求后台的线上格式：帧怎么切都认得、上限正好能过、不合格式的回 error 后断开。
// 字节由测试自己拼（见 askpass-test-fixture.ts），不用产品代码的编码函数。
import { afterEach, expect, it } from "vitest";
import {
  CONTROL_FRAME, PASSWORD_FRAME, PLAIN_COMMAND, cleanupAskpass, controlFrame, encodeFrame, errorEvents, frameHeader, startAskpass,
} from "./askpass-test-fixture.ts";

const MAX_CONTROL_BYTES = 256 * 1024;
const OPEN = { v: 1, type: "open", ...PLAIN_COMMAND };

afterEach(cleanupAskpass);

it("线上格式：一帧被切成一个字节一个字节送来（切在汉字中间）也认得，内容不变", async () => {
  const env = await startAskpass();
  const client = await env.connect();
  client.socket.setNoDelay(true);
  const command = { ...PLAIN_COMMAND, argv: ["写入", "**结论。**后文，mixed 中英 text"], reason: "全角标点（，。）也要原样留着" };
  for (const byte of controlFrame({ v: 1, type: "open", ...command })) {
    await new Promise((resolve) => { client.socket.write(Buffer.of(byte), resolve); });
  }
  const { sessionToken } = await client.control();
  await env.claim(String(sessionToken));
  expect((await env.service.listPending()).requests).toMatchObject([command]);
});

it("线上格式：控制消息正好 256 KiB、用途正好 500 字能过", async () => {
  const env = await startAskpass();
  const client = await env.connect();
  const message = { ...OPEN, reason: "用".repeat(500), argv: [""] };
  const spare = MAX_CONTROL_BYTES - Buffer.byteLength(JSON.stringify(message), "utf8");
  const frame = controlFrame({ ...message, argv: ["a".repeat(spare)] });
  expect(frame.length).toBe(MAX_CONTROL_BYTES + 5);
  client.socket.write(frame);
  expect(await client.control()).toMatchObject({ v: 1, type: "opened" });
});

it("线上格式：三种程序都能发起，编号各不相同", async () => {
  const env = await startAskpass();
  const tokens = [];
  for (const program of ["sudo", "ssh-add", "ssh-keygen"]) tokens.push((await env.open({ ...PLAIN_COMMAND, program })).sessionToken);
  expect(new Set(tokens).size).toBe(3);
});

const BAD_FRAMES: readonly (readonly [string, Buffer])[] = [
  ["控制消息超过 256 KiB（只看长度就该拒，不等正文收完）", frameHeader(CONTROL_FRAME, MAX_CONTROL_BYTES + 1)],
  ["密码帧超过 1024 字节", frameHeader(PASSWORD_FRAME, 1025)],
  ["类型不认识", encodeFrame(9, Buffer.from("x"))],
  ["正文是空的", encodeFrame(CONTROL_FRAME, Buffer.alloc(0))],
  ["不是 JSON", encodeFrame(CONTROL_FRAME, Buffer.from("{不是 JSON", "utf8"))],
  ["消息种类不认识", controlFrame({ v: 1, type: "列出全部" })],
  ["程序不在名单里", controlFrame({ ...OPEN, program: "doas" })],
  ["参数是空数组", controlFrame({ ...OPEN, argv: [] })],
  ["参数里有不是文字的", controlFrame({ ...OPEN, argv: ["ls", 1] })],
  ["没写用途", controlFrame({ ...OPEN, reason: "" })],
  ["用途 501 字", controlFrame({ ...OPEN, reason: "用".repeat(501) })],
  ["claim 没带会话", controlFrame({ v: 1, type: "claim", prompt: "Password:" })],
];

it("线上格式：超长、类型不认识、内容不合格式，都回 BAD_MESSAGE 后断开，不登记任何东西", async () => {
  const env = await startAskpass();
  for (const [what, bytes] of BAD_FRAMES) {
    const client = await env.connect();
    client.socket.write(bytes);
    expect(await client.drain(), what).toEqual(errorEvents("BAD_MESSAGE"));
  }
  expect((await env.service.listPending()).requests).toEqual([]);
  await env.open();
});

it("线上格式：版本不对回 VERSION_MISMATCH，会话不认识回 UNKNOWN_SESSION，都断开", async () => {
  const env = await startAskpass();
  const newer = await env.connect();
  newer.send({ ...OPEN, v: 2 });
  expect(await newer.drain()).toEqual(errorEvents("VERSION_MISMATCH"));
  expect(await (await env.sendClaim("0".repeat(64))).drain()).toEqual(errorEvents("UNKNOWN_SESSION"));
});
