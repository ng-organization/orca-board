// 点提醒进对话：后台拼的链接交给看板用的同一份 parseAlertNavigationUrl 认，AI、焦点、问题号都要对。
import { AlertTriggeredItemSchema, parseAlertNavigationUrl, type AlertSeverity, type WaitingKind } from "@orca-board/contract";
import { expect, it } from "vitest";
import { buildAlertPushPayload, type AlertTriggeredDraft } from "./alert-payload-builder.ts";

const ORIGIN = "https://board.example";
const AGENT_ID = "m1:t2";
const QUESTION_ID = "q:askperm0001";

interface AlertCase {
  readonly label: string;
  readonly severity: AlertSeverity;
  readonly waitingKind: WaitingKind | null;
  readonly questionId: string | null;
}

function draftOf({ severity, waitingKind, questionId }: AlertCase, agentIds: readonly string[]): AlertTriggeredDraft {
  return {
    kind: "alert_triggered", tag: "alert", severity, waitingKind, merged: agentIds.length > 1, agentCount: agentIds.length,
    items: agentIds.map((agentId) => AlertTriggeredItemSchema.parse({
      agentId, agentName: "Claude", provider: "claude_code", projectId: `repo:${"a1".repeat(12)}`, projectName: "orca-board",
      status: severity, waitingKind, questionId,
    })),
    unreadCounts: { total: agentIds.length, waiting: 0, error: 0, newReply: 0 },
  };
}

it.each<AlertCase & { readonly query: string }>([
  { label: "等你回答", severity: "waiting", waitingKind: "answer", questionId: QUESTION_ID, query: "focus=waiting&question=q%3Aaskperm0001" },
  { label: "等你批准", severity: "waiting", waitingKind: "approval", questionId: QUESTION_ID, query: "focus=waiting&question=q%3Aaskperm0001" },
  { label: "等你批准，还不知道问题号", severity: "waiting", waitingKind: "approval", questionId: null, query: "focus=waiting" },
  { label: "出错", severity: "error", waitingKind: null, questionId: null, query: "focus=error" },
  { label: "新回复", severity: "new_reply", waitingKind: null, questionId: null, query: "focus=new_reply" },
])("单个 AI 的提醒（$label）：拼出来的链接认回去是同一个 AI、焦点和问题号", async (alert) => {
  const { url } = await buildAlertPushPayload(draftOf(alert, [AGENT_ID]));
  // 参数名写死：手机上可能还装着旧版看板，只认这几个名字，不能两头一起悄悄改名。
  expect(url).toBe(`/?agent=m1%3At2&${alert.query}`);
  expect(parseAlertNavigationUrl(url, ORIGIN)).toEqual({ agentId: AGENT_ID, focus: alert.severity, questionId: alert.questionId });
});

it("几个 AI 合成一条的提醒开首页，不指向任何一个对话", async () => {
  const { url } = await buildAlertPushPayload(draftOf({ label: "等你", severity: "waiting", waitingKind: null, questionId: null }, [AGENT_ID, "m1:t3"]));
  expect(url).toBe("/");
  expect(parseAlertNavigationUrl(url, ORIGIN)).toBeNull();
});
