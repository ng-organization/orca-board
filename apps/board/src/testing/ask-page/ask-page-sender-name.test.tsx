// @vitest-environment happy-dom
import { AgentSummarySchema, contractParts, type AgentSummary, type ProjectGroup } from "@orca-board/contract";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderMainStageSubpage } from "../../agents/sidebar/MainStageSubpage.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";

const NOW = "2026-12-25T10:00:00.000Z";
const PROJECT_ID = "repo:2222222222222222";
const { ListAsksOutputSchema } = contractParts["work-groups/answer"].values;

function makeAgent(terminalId: string, machineCode: string, name: string): AgentSummary {
  return AgentSummarySchema.parse({
    id: terminalId, terminalId, machineCode, machineLabel: null, projectId: PROJECT_ID, name, provider: "claude_code",
    status: "idle", waitingKind: null, statusSince: NOW, activity: null, turnSeq: 1, conversationSeq: 1,
    parentTerminalId: null, roleLabel: null, groupLabel: null,
  });
}

function renderAsksPage(from: string, agents: readonly AgentSummary[]): void {
  const asks = ListAsksOutputSchema.parse({
    now: NOW, unreadable: [],
    items: [{
      groupId: "wg-1844-aaaaaa", projectId: PROJECT_ID,
      entry: {
        id: "t1#1", seq: 1, time: NOW, from, role: "lead", kind: "decide", summary: "选哪个 -> 甲", links: [], read: false,
        ask: {
          question: "选哪个", options: ["甲", "乙"], recommendation: "甲", reason: "更稳", needs: "decide", optionEffects: [null, null],
          version: 1, since: NOW, fromLead: true, issueNumber: 1844, projectId: PROJECT_ID,
        },
      },
    }],
  });
  const project: ProjectGroup = { id: PROJECT_ID, name: "orca-board", kind: "remote_repo", machineCode: null, agents: [...agents], terminals: [] };
  const unused = vi.fn();
  render(renderMainStageSubpage({
    activeMainPage: "asks", locale: "zh-CN", projects: [project], referenceNowMs: Date.parse(NOW), issueDetailNode: null, onVersionMismatch: unused,
    apiBundle: createBoardApiClient({
      baseUrl: window.location.origin, getToken: () => "tok-owner",
      fetch: () => Promise.resolve(Response.json(asks)),
    }),
    asks: { approvalsCount: 0, onOpenApprovals: unused, onBackToOverview: unused },
    subpages: {
      selectedProjectId: null, onSelectProjectId: unused, selectedIssue: null, onSelectIssue: unused, openIssueFromOverview: unused,
      setSelectedIssue: unused, closeIssueDetail: unused, onUnauthorized: unused,
    },
  }));
}

afterEach(cleanup);

describe("「等你定」页卡片写的提问人是真正提问的那个 AI", () => {
  it("两台机器上终端编号一样时，各写各的名字", async () => {
    renderAsksPage("m1:t1", [makeAgent("m1:t1", "m1", "提问的负责人"), makeAgent("m2:t1", "m2", "别的机器上的 AI")]);
    const card = await screen.findByTestId("ask-card");
    expect(card.textContent).toContain("提问的负责人");
    expect(card.textContent).not.toContain("别的机器上的 AI");
  });

  it("提问人的编号不带机器时，只认本机的那个 AI", async () => {
    renderAsksPage("t1", [makeAgent("m1:t1", "m1", "提问的负责人"), makeAgent("m2:t1", "m2", "别的机器上的 AI")]);
    const card = await screen.findByTestId("ask-card");
    expect(card.textContent).toContain("提问的负责人");
    expect(card.textContent).not.toContain("别的机器上的 AI");
  });

  it("提问的 AI 已关闭时，不写成别的机器上编号一样的 AI", async () => {
    renderAsksPage("m1:t1", [makeAgent("m2:t1", "m2", "别的机器上的 AI")]);
    const card = await screen.findByTestId("ask-card");
    expect(card.textContent).not.toContain("别的机器上的 AI");
  });
});
