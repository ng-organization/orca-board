import { expect, it } from "vitest";
import { buildAlertNavigationUrl, parseAlertNavigationUrl } from "./alert-events.ts";

const ORIGIN = "https://board.example";

it.each([
  { what: "外站地址", url: "https://evil.example/?agent=m1:t1&focus=waiting" },
  { what: "协议相对的外站地址", url: "//evil.example/?agent=m1:t1&focus=waiting" },
  { what: "伪协议", url: "javascript:alert(1)" },
  { what: "data: 地址", url: "data:text/html,<script>alert(1)</script>" },
  { what: "同主机不同端口", url: "https://board.example:8443/?agent=m1:t1&focus=waiting" },
  { what: "同主机降级成 http", url: "http://board.example/?agent=m1:t1&focus=waiting" },
  { what: "同站的别的页面", url: "/settings?agent=m1:t1&focus=waiting" },
  { what: "缺 AI 编号", url: "/?focus=waiting" },
  { what: "AI 编号为空", url: "/?agent=&focus=waiting" },
  { what: "AI 编号不合格", url: "/?agent=%3Cscript%3E&focus=waiting" },
  { what: "缺焦点", url: "/?agent=m1:t1" },
  { what: "焦点是等你的原因，不在三类里", url: "/?agent=m1:t1&focus=approval" },
  { what: "焦点是别的 AI 状态，不在三类里", url: "/?agent=m1:t1&focus=idle" },
  { what: "完全不是地址", url: "::::" },
  { what: "空串", url: "" },
])("认链接时拦下：$what", ({ url }) => {
  expect(parseAlertNavigationUrl(url, ORIGIN)).toBeNull();
});

// 参数名在这里写死：手机上已经收到的提醒带着旧链接，改名就点不开了。
it.each([
  { url: "/?agent=m1%3Aclaude-7f3a&focus=waiting&question=q%3Aaskperm0001", target: { agentId: "m1:claude-7f3a", focus: "waiting", questionId: "q:askperm0001" } },
  { url: "/?agent=m1:claude-7f3a&focus=waiting", target: { agentId: "m1:claude-7f3a", focus: "waiting", questionId: null } },
  { url: "/?agent=m1:claude-7f3a&focus=new_reply", target: { agentId: "m1:claude-7f3a", focus: "new_reply", questionId: null } },
  { url: "/?agent=m1:claude-7f3a&focus=error", target: { agentId: "m1:claude-7f3a", focus: "error", questionId: null } },
  { url: "/?agent=m1:claude-7f3a&focus=error&question=q:askperm0001", target: { agentId: "m1:claude-7f3a", focus: "error", questionId: "q:askperm0001" } },
] as const)("拼和认互逆，没有问题号就不拼 question：$url", ({ url, target }) => {
  expect(parseAlertNavigationUrl(url, ORIGIN)).toEqual(target);

  const built = buildAlertNavigationUrl(target);
  expect(built.startsWith("/?"), "同源根路径的相对地址").toBe(true);
  expect([...new URL(built, ORIGIN).searchParams]).toEqual([...new URL(url, ORIGIN).searchParams]);
  expect(parseAlertNavigationUrl(built, ORIGIN)).toEqual(target);
});

it("同源的绝对地址也认", () => {
  expect(parseAlertNavigationUrl("https://board.example/?agent=m1:t1&focus=waiting", ORIGIN)).toEqual({ agentId: "m1:t1", focus: "waiting", questionId: null });
});

it("问题号不合格时丢掉问题号，仍进那个 AI 的对话", () => {
  expect(parseAlertNavigationUrl("/?agent=m1:t1&focus=waiting&question=bad", ORIGIN)).toEqual({ agentId: "m1:t1", focus: "waiting", questionId: null });
});

it("拼链接时编号不合格就报错，不拼出坏链接", () => {
  expect(() => buildAlertNavigationUrl({ agentId: "<script>", focus: "error", questionId: null })).toThrow();
  expect(() => buildAlertNavigationUrl({ agentId: "m1:t1", focus: "waiting", questionId: "bad" })).toThrow();
});
