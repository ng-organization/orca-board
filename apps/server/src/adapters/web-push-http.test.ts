import { expect, it } from "vitest";
import { createDefaultWebPushFetch } from "./web-push-http.ts";

// 两条都用连不出去的地址或已中止的信号：万一检查坏了，也不会真往外发。
it("默认发送拒收白名单外的地址，不去连接", async () => {
  await expect(createDefaultWebPushFetch()("https://127.0.0.1:1/", { method: "POST" })).rejects.toThrow("Disallowed push endpoint URL");
});

it("信号已经中止时不发，原样抛出中止原因", async () => {
  const reason = new Error("aborted-before-send");
  const sending = createDefaultWebPushFetch()("https://web.push.apple.com/test", { method: "POST", signal: AbortSignal.abort(reason) });
  await expect(sending).rejects.toBe(reason);
});
