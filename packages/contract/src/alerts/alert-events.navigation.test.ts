import { expect, it } from "vitest";
import { buildAlertNavigationUrl, parseAlertNavigationUrl } from "./alert-events.ts";

const ORIGIN = "https://board.example";

it.each([
  { what: "外站地址", url: "https://evil.example/?agent=m1:t1&focus=waiting" },
  { what: "协议相对的外站地址", url: "//evil.example/?agent=m1:t1&focus=waiting" },
  { what: "伪协议", url: "javascript:alert(1)" },
  { what: "同站的别的页面", url: "/settings?agent=m1:t1&focus=waiting" },
  { what: "缺 AI 编号", url: "/?focus=waiting" },
  { what: "AI 编号不合格", url: "/?agent=%3Cscript%3E&focus=waiting" },
  { what: "缺焦点", url: "/?agent=m1:t1" },
  { what: "焦点不在三类里", url: "/?agent=m1:t1&focus=approval" },
])("认链接时拦下：$what", ({ url }) => {
  expect(parseAlertNavigationUrl(url, ORIGIN)).toBeNull();
});

it("问题号不合格时丢掉问题号，仍进那个 AI 的对话", () => {
  expect(parseAlertNavigationUrl("/?agent=m1:t1&focus=waiting&question=bad", ORIGIN)).toEqual({ agentId: "m1:t1", focus: "waiting", questionId: null });
});

it("拼链接时编号不合格就报错，不拼出坏链接", () => {
  expect(() => buildAlertNavigationUrl({ agentId: "<script>", focus: "error", questionId: null })).toThrow();
  expect(() => buildAlertNavigationUrl({ agentId: "m1:t1", focus: "waiting", questionId: "bad" })).toThrow();
});
