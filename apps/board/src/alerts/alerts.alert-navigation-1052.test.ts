import { AgentIdSchema, QuestionIdSchema } from "@orca-board/contract";
import { expect, it } from "vitest";

// 验收 #1052 标准 1（点开提醒跳到对的 AI / 问题）用到的跳链纯函数：apps/board/src/alerts/alert-navigation.ts。
// 约定导出（工人照此实现，测试只按这几个名字黑盒调用）：
//   type AlertNavigationFocus = "waiting" | "new_reply" | "error";
//   interface AlertNavigationTarget { readonly agentId: string; readonly focus: AlertNavigationFocus; readonly questionId: string | null }
//   parseAlertNavigationUrl(rawUrl: string, origin: string): AlertNavigationTarget | null
//   buildAlertNavigationUrl(target: AlertNavigationTarget): string   // 同源相对地址 "/?agent=<id>&focus=<f>[&question=<qid>]"
// agentId / questionId 按 @orca-board/contract 的 AgentIdSchema / QuestionIdSchema 校验，不合格的一律不放行。

const ORIGIN = "https://board.example";
const AGENT_ID = AgentIdSchema.parse("m1:claude-7f3a");
const QUESTION_ID = QuestionIdSchema.parse("q:askperm0001");

const loadNavigation = () => import("./alert-navigation.ts");

function readQuery(url: string): { readonly origin: string; readonly pathname: string; readonly params: URLSearchParams } {
  const parsed = new URL(url, ORIGIN);
  return { origin: parsed.origin, pathname: parsed.pathname, params: parsed.searchParams };
}

it("AC1 跳链：同源相对地址 /?agent=&focus=waiting&question= 解析出 AI、焦点与问题", async () => {
  const { parseAlertNavigationUrl } = await loadNavigation();
  const raw = `/?agent=${encodeURIComponent(AGENT_ID)}&focus=waiting&question=${encodeURIComponent(QUESTION_ID)}`;

  expect(parseAlertNavigationUrl(raw, ORIGIN)).toEqual({ agentId: AGENT_ID, focus: "waiting", questionId: QUESTION_ID });
});

it("AC1 跳链：没有 question 参数时 questionId 为 null；new_reply 与 error 两种焦点都认", async () => {
  const { parseAlertNavigationUrl } = await loadNavigation();

  expect(parseAlertNavigationUrl(`/?agent=${AGENT_ID}&focus=new_reply`, ORIGIN)).toEqual({
    agentId: AGENT_ID, focus: "new_reply", questionId: null,
  });
  expect(parseAlertNavigationUrl(`/?agent=${AGENT_ID}&focus=error`, ORIGIN)).toEqual({
    agentId: AGENT_ID, focus: "error", questionId: null,
  });
});

it("AC1 跳链：同源的绝对地址也认", async () => {
  const { parseAlertNavigationUrl } = await loadNavigation();

  expect(parseAlertNavigationUrl(`${ORIGIN}/?agent=${AGENT_ID}&focus=waiting`, ORIGIN)).toEqual({
    agentId: AGENT_ID, focus: "waiting", questionId: null,
  });
});

it.each([
  { label: "外站 https 地址", raw: `https://evil.example/?agent=${AGENT_ID}&focus=waiting` },
  { label: "协议相对的外站地址", raw: `//evil.example/?agent=${AGENT_ID}&focus=waiting` },
  { label: "javascript: 伪协议", raw: "javascript:alert(1)" },
  { label: "data: 地址", raw: "data:text/html,<script>alert(1)</script>" },
  { label: "同主机不同端口", raw: `https://board.example:8443/?agent=${AGENT_ID}&focus=waiting` },
  { label: "同主机降级成 http", raw: `http://board.example/?agent=${AGENT_ID}&focus=waiting` },
])("AC1 跳链：拒外链（$label）返回 null", async ({ raw }) => {
  const { parseAlertNavigationUrl } = await loadNavigation();

  expect(parseAlertNavigationUrl(raw, ORIGIN)).toBeNull();
});

it.each([
  { label: "缺 agent", raw: "/?focus=waiting" },
  { label: "agent 为空", raw: "/?agent=&focus=waiting" },
  { label: "agent 不合 AgentIdSchema", raw: "/?agent=%3Cscript%3E&focus=waiting" },
  { label: "缺 focus", raw: `/?agent=${AGENT_ID}` },
  { label: "focus 不在三类之内", raw: `/?agent=${AGENT_ID}&focus=idle` },
  { label: "完全不是地址", raw: "::::" },
  { label: "空串", raw: "" },
])("AC1 跳链：非法参数（$label）返回 null", async ({ raw }) => {
  const { parseAlertNavigationUrl } = await loadNavigation();

  expect(parseAlertNavigationUrl(raw, ORIGIN)).toBeNull();
});

it("AC1 跳链：question 参数不合 QuestionIdSchema 时绝不原样放行", async () => {
  const { parseAlertNavigationUrl } = await loadNavigation();
  const parsed = parseAlertNavigationUrl(`/?agent=${AGENT_ID}&focus=waiting&question=bad`, ORIGIN);

  expect(parsed?.questionId ?? null).toBeNull();
});

it("AC1 跳链：构造出的地址是同源根路径，带 agent / focus / question 三个参数", async () => {
  const { buildAlertNavigationUrl } = await loadNavigation();
  const built = buildAlertNavigationUrl({ agentId: AGENT_ID, focus: "waiting", questionId: QUESTION_ID });
  const query = readQuery(built);

  expect(built.startsWith("/")).toBe(true);
  expect(built.startsWith("//")).toBe(false);
  expect(query.origin).toBe(ORIGIN);
  expect(query.pathname).toBe("/");
  expect(query.params.get("agent")).toBe(AGENT_ID);
  expect(query.params.get("focus")).toBe("waiting");
  expect(query.params.get("question")).toBe(QUESTION_ID);
});

it("AC1 跳链：没有问题时构造的地址不带 question 参数", async () => {
  const { buildAlertNavigationUrl } = await loadNavigation();
  const query = readQuery(buildAlertNavigationUrl({ agentId: AGENT_ID, focus: "new_reply", questionId: null }));

  expect(query.params.get("agent")).toBe(AGENT_ID);
  expect(query.params.get("focus")).toBe("new_reply");
  expect(query.params.has("question")).toBe(false);
});

it("AC1 跳链：构造与解析互逆", async () => {
  const { buildAlertNavigationUrl, parseAlertNavigationUrl } = await loadNavigation();
  const target = { agentId: AGENT_ID, focus: "error", questionId: QUESTION_ID } as const;

  expect(parseAlertNavigationUrl(buildAlertNavigationUrl(target), ORIGIN)).toEqual(target);
});
