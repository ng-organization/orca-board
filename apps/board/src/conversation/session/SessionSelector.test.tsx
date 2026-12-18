// @vitest-environment happy-dom
import { ConversationSessionSummarySchema, type ConversationSessionSummary } from "@orca-board/contract";
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { SessionSelector, formatSessionStartedAt } from "./SessionSelector.tsx";

afterEach(cleanup);

function makeSession(overrides: Readonly<Record<string, unknown>>): ConversationSessionSummary {
  return ConversationSessionSummarySchema.parse({
    sessionId: "sess-1",
    order: 1,
    startedAt: "2026-03-14T02:15:00.000Z",
    lastActivityAt: "2026-06-29T18:45:00.000Z",
    title: "修复登录鉴权",
    isCurrent: false,
    ...overrides,
  });
}

function makeThreeSessions(): readonly [
  ConversationSessionSummary,
  ConversationSessionSummary,
  ConversationSessionSummary,
] {
  return [
    makeSession({
      sessionId: "sess-1", order: 1,
      startedAt: "2026-03-14T02:15:00.000Z", lastActivityAt: "2026-06-29T18:45:00.000Z",
      title: "第一轮排查", isCurrent: false,
    }),
    makeSession({
      sessionId: "sess-2", order: 2,
      startedAt: "2026-04-02T08:30:00.000Z", lastActivityAt: "2026-07-19T21:10:00.000Z",
      title: null, isCurrent: true,
    }),
    makeSession({
      sessionId: "sess-3", order: 3,
      startedAt: "2026-05-10T11:00:00.000Z", lastActivityAt: "2026-08-01T23:59:00.000Z",
      title: "当前对话标题", isCurrent: true,
    }),
  ];
}

it("renders sessions in reverse order using startedAt, shows a single Current badge, and handles null titles cleanly", () => {
  const [s1, s2, s3] = makeThreeSessions();
  render(
    <SessionSelector
      locale="zh-CN"
      sessions={[s1, s2, s3]}
      activeSessionId={null}
      loading={false}
      errorCode={null}
      onSelectSession={vi.fn()}
    />,
  );

  const buttons = screen.getAllByRole("button");
  expect(buttons).toHaveLength(3);
  expect(buttons[0]?.getAttribute("data-testid")).toBe("session-item-sess-3");
  expect(buttons[1]?.getAttribute("data-testid")).toBe("session-item-sess-2");
  expect(buttons[2]?.getAttribute("data-testid")).toBe("session-item-sess-1");

  expect(buttons[0]?.textContent).toContain("第 3 次对话");
  expect(buttons[0]?.textContent).toContain("当前");
  expect(buttons[1]?.textContent).toContain("第 2 次对话");
  expect(buttons[1]?.textContent).not.toContain("当前");
  expect(buttons[1]?.textContent).not.toContain("null");
  expect(buttons[1]?.textContent).not.toContain("undefined");

  const expectedS1Time = formatSessionStartedAt("zh-CN", s1.startedAt);
  const wrongLastActivityTime = formatSessionStartedAt("zh-CN", s1.lastActivityAt);
  expect(expectedS1Time).not.toBeNull();
  expect(wrongLastActivityTime).not.toBeNull();
  expect(wrongLastActivityTime).not.toBe(expectedS1Time);
  expect(buttons[2]?.textContent).toContain(expectedS1Time ?? "");
  expect(buttons[2]?.textContent).not.toContain(wrongLastActivityTime ?? "");
});

it("passes null only for the primary current row and passes sessionId for non-primary duplicate isCurrent rows", async () => {
  const user = userEvent.setup();
  const onSelectSession = vi.fn();
  render(
    <SessionSelector
      locale="zh-CN"
      sessions={makeThreeSessions()}
      activeSessionId={null}
      loading={false}
      errorCode={null}
      onSelectSession={onSelectSession}
    />,
  );

  await user.click(screen.getByTestId("session-item-sess-1"));
  expect(onSelectSession).toHaveBeenLastCalledWith("sess-1");

  await user.click(screen.getByTestId("session-item-sess-2"));
  expect(onSelectSession).toHaveBeenLastCalledWith("sess-2");

  await user.click(screen.getByTestId("session-item-sess-3"));
  expect(onSelectSession).toHaveBeenLastCalledWith(null);
});
