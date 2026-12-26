// 不变式（#1998）：认外壳的耗时不随文字长度爆炸。它在看板服务的主线程上跑，慢了整个看板都停。
import { expect, it } from "vitest";
import { isHcFromEnvelopeMessage } from "./claude-turn-starter.ts";

const FILLER = "b".repeat(27);

it.each([
  { label: "人打了半个外壳没收尾", text: `<hc from ${FILLER.slice(0, 22)}`, expected: false },
  { label: "转发的话里夹着半个外壳和单引号", text: `<hc from="t3 lead">看 <hc ${FILLER}' 这段</hc>`, expected: true },
])("$label：当场认完", ({ text, expected }) => {
  const startedMs = performance.now();
  expect(isHcFromEnvelopeMessage(text)).toBe(expected);
  // 正常不到 1 毫秒；指数级回溯时这个长度要好几秒，再长几个字就停不下来。
  expect(performance.now() - startedMs).toBeLessThan(500);
});
