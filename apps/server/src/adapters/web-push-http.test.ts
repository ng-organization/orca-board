import { beforeEach, expect, it, vi } from "vitest";
import { createDefaultWebPushFetch } from "./web-push-http.ts";

// 真发请求只有 node:https 这一个出口，在这里堵死：哪怕检查坏了，也只会记下一笔、报错，一个字节都出不去。
const outgoing = vi.hoisted((): unknown[] => []);
vi.mock("node:https", () => ({
  request: (url: unknown): never => {
    outgoing.push(url);
    throw new Error("blocked by test: node:https request");
  },
}));

beforeEach(() => {
  outgoing.length = 0;
});

it("默认发送拒收白名单外的地址，不发请求", async () => {
  await expect(createDefaultWebPushFetch()("https://127.0.0.1:1/", { method: "POST" })).rejects.toThrow("Disallowed push endpoint URL");
  expect(outgoing).toEqual([]);
});

it("信号已经中止时不发请求，原样抛出中止原因", async () => {
  const reason = new Error("aborted-before-send");
  const sending = createDefaultWebPushFetch()("https://web.push.apple.com/test", { method: "POST", signal: AbortSignal.abort(reason) });
  await expect(sending).rejects.toBe(reason);
  expect(outgoing).toEqual([]);
});
