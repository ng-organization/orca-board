// @vitest-environment happy-dom
// 验收测试：#488（看对话：AI 回复里的 Markdown 排版）标准 10：工单详情的 Markdown 显示不变坏。
// 对话区改成和工单详情共用一套 Markdown 后，工单详情正文和留言照样排版、链接照样安全。
// 「现有工单详情的测试不改弱、全过」靠判单时核对 IssueDetailView.test.tsx、SidebarIssuesPage.test.tsx 的哈希并跑一遍。
import { ProjectIdSchema } from "@orca-board/contract";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { IssueDetailView } from "./IssueDetailView.tsx";

const PROJECT_ID = ProjectIdSchema.parse("repo:bbbbbbbbbbbbbbbb");
const SCRIPT_SCHEME = ["java", "script"].join("");

const ISSUE_BODY = [
  "# 正文标题",
  "**加粗词** 和 *斜体词* 和 `行内码` 和 ~~删除词~~",
  "1. 步骤一\n2. 步骤二",
  "- [x] 已完成\n- [ ] 未完成",
  "> 引用一句",
  "| 列甲 | 列乙 |\n| --- | --- |\n| 值一 | 值二 |",
  "```\n  缩进  代码\n```",
  "[正文链接](https://example.com/body)",
].join("\n\n");

const COMMENT_BODY = `**留言加粗** 和 [坏链接](${SCRIPT_SCHEME}:alert(1)) 和 [好链接](https://example.com/ok)`;

afterEach(() => {
  cleanup();
});

function issuePayload(): Record<string, unknown> {
  return {
    number: 488, title: "Markdown sample issue", url: "https://example.com/issues/488", labels: [],
    updatedAt: "2026-12-14T09:00:00.000Z", closedAt: null, pullRequests: [], workGroups: [], body: ISSUE_BODY,
    comments: [{ author: "octo", createdAt: "2026-12-14T09:00:00.000Z", body: COMMENT_BODY }],
  };
}

async function renderIssue(): Promise<HTMLElement> {
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-owner",
    fetch: () => Promise.resolve(new Response(JSON.stringify(issuePayload()), { status: 200, headers: { "content-type": "application/json" } })),
  });
  const { container } = render(
    <IssueDetailView
      locale="zh-CN" apiBundle={apiBundle} target={{ projectId: PROJECT_ID, number: 488 }} projects={[]}
      onClose={vi.fn()} onOpenAgent={vi.fn()} onUnauthorized={vi.fn()} onVersionMismatch={vi.fn()}
    />,
  );
  await screen.findByText("加粗词");
  return container;
}

it("标准10：工单详情正文的粗体、斜体、行内码、删除线、标题、列表、任务列表、引用、表格、代码块照样排版", async () => {
  const root = await renderIssue();
  expect(Array.from(root.querySelectorAll("strong, b")).map((el) => el.textContent)).toContain("加粗词");
  expect(Array.from(root.querySelectorAll("em, i")).map((el) => el.textContent)).toContain("斜体词");
  expect(Array.from(root.querySelectorAll("del, s")).map((el) => el.textContent)).toContain("删除词");
  expect(within(root).getByRole("heading", { name: "正文标题" })).toBeTruthy();
  const steps = Array.from(root.querySelectorAll("ol")).find((ol) => ol.textContent.includes("步骤一"));
  expect(Array.from(steps?.querySelectorAll("li") ?? []).map((el) => el.textContent.trim())).toEqual(["步骤一", "步骤二"]);
  expect(within(root).getAllByRole("checkbox")).toHaveLength(2);
  expect(root.querySelector("blockquote")?.textContent).toContain("引用一句");
  expect(Array.from(root.querySelectorAll("td")).map((el) => el.textContent.trim())).toEqual(["值一", "值二"]);
  expect(root.querySelector("pre")?.textContent).toContain("  缩进  代码");
  expect(Array.from(root.querySelectorAll("code")).map((el) => el.textContent)).toContain("行内码");
  expect(root.textContent).not.toContain("**");
});

it("标准10：工单详情里 https 链接照样可点、新页打开带 rel，javascript: 链接照样不可点", async () => {
  const root = await renderIssue();
  for (const [name, href] of [["正文链接", "https://example.com/body"], ["好链接", "https://example.com/ok"]] as const) {
    const link = within(root).getByRole("link", { name });
    expect(link.getAttribute("href")).toBe(href);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  }
  expect(root.textContent).toContain("坏链接");
  const bad = screen.getByText("坏链接").closest("a");
  expect(bad?.getAttribute("href") ?? "").not.toMatch(/script:/iu);
  expect(Array.from(root.querySelectorAll("strong, b")).map((el) => el.textContent)).toContain("留言加粗");
});
