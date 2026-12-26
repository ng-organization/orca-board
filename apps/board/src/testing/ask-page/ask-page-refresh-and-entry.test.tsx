// @vitest-environment happy-dom
import { contractParts, type ContractOutputs } from "@orca-board/contract";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardConnectionState } from "../../agents/state/board-store.ts";
import { AskPageConnected } from "../../work-groups/AskPageConnected.tsx";
import type { AskPageApi } from "../../work-groups/use-ask-page.ts";
import { WorkOverviewPage } from "../../work-groups/WorkOverviewPage.tsx";

const NOW = "2026-12-25T10:00:00.000Z";
const { WorkOverviewSchema } = contractParts["work-groups/overview"].values;

function makeApi() {
  const listAsks = vi.fn<AskPageApi["listAsks"]>((): Promise<ContractOutputs["workGroups"]["listAsks"]> =>
    Promise.resolve({ now: NOW, items: [], unreadable: [] }));
  const unused = (): Promise<never> => Promise.reject(new Error("not used here"));
  const api: AskPageApi = { listAsks, answer: unused, undoAnswer: unused, checkAnswer: unused };
  return { api, listAsks };
}

function makePage(api: AskPageApi, connectionState: BoardConnectionState) {
  return <AskPageConnected locale="zh-CN" api={api} connectionState={connectionState} approvalsCount={0} onOpenApprovals={vi.fn()} />;
}

afterEach(() => {
  cleanup();
});

describe("「等你定」页什么时候重新取", () => {
  it("断线后连上就重新取", async () => {
    const { api, listAsks } = makeApi();
    const { rerender } = render(makePage(api, "connected"));
    await screen.findByText("暂无等你定的事");
    rerender(makePage(api, "reconnecting"));
    expect(listAsks).toHaveBeenCalledTimes(1);
    rerender(makePage(api, "connected"));
    await vi.waitFor(() => { expect(listAsks).toHaveBeenCalledTimes(2); });
    await act(async () => { await Promise.resolve(); });
  });

  it("从后台切回来就重新取", async () => {
    const { api, listAsks } = makeApi();
    render(makePage(api, "connected"));
    await screen.findByText("暂无等你定的事");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    await vi.waitFor(() => { expect(listAsks).toHaveBeenCalledTimes(2); });
  });
});

it("总览「查看全部 N 件」只数这页会列出的，不算等批准的 AI、没记答复的和待核对的单", () => {
  const item = (id: string, fields: Readonly<Record<string, unknown>> = {}) => ({
    id, kind: "answer", unrecorded: false, question: id, issue: null, agentName: "Lead", since: NOW,
    target: { type: "agent", agentId: "m1:t1" }, ...fields,
  });
  const empty = { status: "ok", items: [], gaps: [], unrecordedCount: 0 };
  const data = WorkOverviewSchema.parse({
    generatedAt: NOW,
    waiting: {
      ...empty, beforeUpdate: [],
      items: [item("report/a_1"), item("report/a_2", { kind: "act" }), item("report/a_3", { unrecorded: true }), item("agent/m1:t2", { kind: "approval", target: { type: "agent", agentId: "m1:t2" } }), item("review/repo:2222222222222222#7", { kind: "review" })],
    },
    inProgress: empty, queued: empty, justMerged: empty,
  });
  render(
    <WorkOverviewPage
      locale="zh-CN" nowMs={Date.parse(NOW)} state={{ status: "ready", data, isRefreshing: false }}
      onOpenAgent={vi.fn()} onOpenIssue={vi.fn()} onRetry={vi.fn()} onOpenAsks={vi.fn()}
    />,
  );
  expect(screen.getByRole("button", { name: /查看全部/u }).textContent).toBe("查看全部 2 件");
});
