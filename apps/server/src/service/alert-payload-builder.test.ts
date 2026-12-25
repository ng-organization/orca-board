// 推送文案：只写谁 · 哪个项目 · 什么事，带跳转链接和未处理计数；项目名、AI 名先过私人词过滤。
import type { AlertSeverity, AlertTriggeredItem } from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  buildAlertPushPayload,
  computeAlertUnreadCounts,
  type AlertTriggeredDraft,
  type PrivateTextField,
  type PrivateTextFilter,
} from "./alert-payload-builder.ts";
import { PROJECT_ORCA, PROJECT_TODO, agentEntry } from "./alert-rule-engine-test-fixture.ts";

const CLAUDE: AlertTriggeredItem = {
  agentId: "m1:t1", agentName: "Claude", provider: "claude_code", projectId: PROJECT_ORCA.id, projectName: "orca-board",
  status: "waiting", waitingKind: "approval", questionId: null,
};
const AGY: AlertTriggeredItem = {
  ...CLAUDE, agentId: "m1:t2", agentName: "agy", provider: "agy", projectId: PROJECT_TODO.id, projectName: "todo-hub",
};

function draft(severity: AlertSeverity, first: AlertTriggeredItem, ...rest: readonly AlertTriggeredItem[]): AlertTriggeredDraft {
  const items = [first, ...rest];
  return {
    kind: "alert_triggered", tag: rest.length === 0 ? `agent:${first.agentId}` : "merged", severity, waitingKind: first.waitingKind,
    merged: rest.length > 0, agentCount: items.length, items,
    unreadCounts: { total: items.length, waiting: items.length, error: 0, newReply: 0 },
  };
}

it.each([
  { waitingKind: "approval", body: "Claude · orca-board · 等你批准" },
  { waitingKind: null, body: "Claude · orca-board · 等你处理" },
] as const)("默认中文，单条 waitingKind=$waitingKind：$body，title、tag、链接原样带上", async ({ waitingKind, body }) => {
  const payload = await buildAlertPushPayload(draft("waiting", { ...CLAUDE, waitingKind }));
  expect(payload.title).toBe("orca-board");
  expect(payload.body).toBe(body);
  expect(payload.tag).toBe("agent:m1:t1");
  expect(payload.url).toBe("/?agent=m1%3At1&focus=waiting");
});

it.each([
  { severity: "error", locale: "zh-CN", body: "Claude · orca-board · 出错", url: "/?agent=m1%3At1&focus=error" },
  { severity: "new_reply", locale: "zh-CN", body: "Claude · orca-board · 待查看", url: "/?agent=m1%3At1&focus=new_reply" },
  { severity: "error", locale: "en", body: "Claude · orca-board · error", url: "/?agent=m1%3At1&focus=error" },
  { severity: "new_reply", locale: "en", body: "Claude · orca-board · To review", url: "/?agent=m1%3At1&focus=new_reply" },
] as const)("单条 $severity（$locale）：title 为 orca-board，链接指向对应 AI 与焦点", async ({ severity, locale, body, url }) => {
  const payload = await buildAlertPushPayload(
    draft(severity, { ...CLAUDE, status: severity, waitingKind: null }),
    { locale },
  );
  expect(payload.title).toBe("orca-board");
  expect(payload.body).toBe(body);
  expect(payload.url).toBe(url);
});

it("单条等你回答：链接带上问题号", async () => {
  const payload = await buildAlertPushPayload(draft("waiting", { ...CLAUDE, waitingKind: "answer", questionId: "q:00000001" }));
  expect(payload.title).toBe("orca-board");
  expect(payload.body).toBe("Claude · orca-board · 等你回答");
  expect(payload.url).toBe("/?agent=m1%3At1&focus=waiting&question=q%3A00000001");
});

it("英文单条等你登录：没有问题号时链接只带 AI 和焦点；过滤钩子依次收到 AI 名、项目名", async () => {
  const fieldsSeen: PrivateTextField[] = [];
  const payload = await buildAlertPushPayload(draft("waiting", { ...CLAUDE, waitingKind: "login" }), {
    locale: "en",
    filterPrivateText: (text, field) => {
      fieldsSeen.push(field);
      return text;
    },
  });
  expect(payload.title).toBe("orca-board");
  expect(payload.body).toBe("Claude · orca-board · waiting for login");
  expect(payload.url).toBe("/?agent=m1%3At1&focus=waiting");
  expect(fieldsSeen).toEqual(["agentName", "projectName"]);
});

it("中文合并：title 为 orca-board，按项目计数，多的排前面", async () => {
  const reply = { status: "new_reply", waitingKind: null } as const;
  const payload = await buildAlertPushPayload(
    draft("new_reply", { ...AGY, ...reply }, { ...CLAUDE, ...reply }, { ...CLAUDE, ...reply, agentId: "m1:t3" }),
  );
  expect(payload.title).toBe("orca-board");
  expect(payload.body).toBe("3 个 AI 待查看 · orca-board 2、todo-hub 1");
});

it("英文合并 error，title 为 orca-board，链接回首页", async () => {
  const event = draft("error", { ...CLAUDE, status: "error", waitingKind: null }, { ...AGY, status: "new_reply", waitingKind: null });
  const payload = await buildAlertPushPayload(event, { locale: "en" });
  expect(payload.title).toBe("orca-board");
  expect(payload.body).toBe("2 AIs error · orca-board 1, todo-hub 1");
  expect(payload.url).toBe("/");
});

it.each([
  { states: [], counts: { total: 0, waiting: 0, error: 0, newReply: 0 } },
  {
    states: ["waiting:approval", "waiting:login", "error", "new_reply", "new_reply", "working", "idle", "unreported"],
    counts: { total: 5, waiting: 2, error: 1, newReply: 2 },
  },
] as const)("未处理计数只数 waiting、error、new_reply：$states", ({ states, counts }) => {
  const agents = states.map((state, i) => agentEntry(`m1:t${String(i + 1)}`, state).agent);
  expect(computeAlertUnreadCounts(agents)).toEqual(counts);
});

const PRIVATE: Readonly<Record<string, string>> = { "acme-secret-app": "一个项目", "alice-laptop-bot": "一个 AI" };
const SECRET: AlertTriggeredItem = { ...AGY, agentName: "alice-laptop-bot", projectName: "acme-secret-app" };

it.each<{ what: string; event: AlertTriggeredDraft; filter: PrivateTextFilter; body: string }>([
  {
    what: "异步过滤单条，AI 名和项目名都换掉",
    event: draft("waiting", SECRET),
    filter: (text) => Promise.resolve(PRIVATE[text] ?? text),
    body: "一个 AI · 一个项目 · 等你批准",
  },
  {
    what: "同步过滤合并文案，没命中的照原样计数",
    event: draft("waiting", SECRET, CLAUDE, { ...CLAUDE, agentId: "m1:t3" }),
    filter: (text) => PRIVATE[text] ?? text,
    body: "3 个 AI 等你处理 · orca-board 2、一个项目 1",
  },
])("私人词$what，原文不进载荷", async ({ event, filter, body }) => {
  const payload = await buildAlertPushPayload(event, { filterPrivateText: filter });
  expect(payload.body).toBe(body);
  expect(JSON.stringify(payload)).not.toContain("acme-secret-app");
  expect(JSON.stringify(payload)).not.toContain("alice-laptop-bot");
});

it.each<{ what: string; filter: PrivateTextFilter; error: string }>([
  {
    what: "都异步失败时抛第一个 AI 名的错",
    filter: (text, field) => Promise.reject(new Error(`${field} rejects ${text}`)),
    error: "agentName rejects Claude",
  },
  {
    what: "AI 名异步失败、项目名同步抛时抛同步那个错",
    filter: (text, field) => {
      if (field === "agentName") return Promise.reject(new Error(`agent rejects ${text}`));
      throw new Error(`project throws ${text}`);
    },
    error: "project throws orca-board",
  },
])("过滤钩子$what，不留没人接的 rejection", async ({ filter, error }) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const build = async (): Promise<unknown> => buildAlertPushPayload(draft("waiting", CLAUDE, AGY), { filterPrivateText: filter });
    await expect(build()).rejects.toThrow(error);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
