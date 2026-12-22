// @vitest-environment happy-dom
import { AgentSummarySchema, parseJson, type AgentProvider, type SlashCommand } from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { MessageComposer } from "../composer/MessageComposer.tsx";

// #1173 验收标准第 2 条（输入框这一层）：Claude 和 agy 的对话里，输入框敲 / 都弹出技能与命令列表，
// 占位文字提示可以用 /，筛选用同一套真模糊匹配（/pact 词中片段、/gwd 首字母缩写、/压缩 简介中文）；
// grill-me 带「内置」角标且只出现一次；选中后整句发出。清单接口和发话接口都在浏览器这一侧造假，不起后台。

afterEach(() => {
  cleanup();
});

const entry = (name: string, description: string, builtin = false): SlashCommand => ({
  name, description, argumentHint: null, aliases: [], builtin,
});

const LIST: readonly SlashCommand[] = [
  entry("grill-me", "Grill the user about a plan, one question at a time", true),
  entry("compact-handoff", "把当前对话压缩成交接文档"),
  entry("grill-with-docs", "Interview the owner against the project docs"),
  entry("deploy-preview", "一键部署到预发环境"),
  entry("compact", "Free up context", true),
];

const PostBodySchema = z.looseObject({ text: z.string() });

interface Traffic {
  readonly listRequests: string[];
  readonly posted: string[];
}

function fakeBoardFetch(traffic: Traffic): typeof globalThis.fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(request.url).pathname);
    if (request.method === "POST" && path.endsWith("/messages")) {
      traffic.posted.push(parseJson(await request.text(), PostBodySchema).text);
      const agentId = path.split("/")[3] ?? "m1:t1";
      const reply = { messageId: "msg:0a0b0c0d0e0f", agentId, deliveryState: "delivered", sentAt: "2026-12-22T10:00:01.000Z", imageCount: 0 };
      return Response.json(reply);
    }
    traffic.listRequests.push(path);
    return Response.json({ supported: true, commands: [...LIST], fetchedAt: "2026-12-22T10:00:00.000Z" });
  };
}

function agentFor(provider: AgentProvider) {
  const id = provider === "agy" ? "m1:t2" : "m1:t1";
  return AgentSummarySchema.parse({
    id, terminalId: id, machineCode: "m1", machineLabel: null, projectId: "repo:2222222222222222",
    name: provider === "agy" ? "agy-1173" : "claude-1173", parentTerminalId: null, roleLabel: null, groupLabel: null,
    provider, status: "idle", waitingKind: null, statusSince: "2026-12-22T09:59:00.000Z", activity: null, turnSeq: 1,
  });
}

function mountComposer(provider: AgentProvider): { readonly traffic: Traffic; readonly textarea: HTMLTextAreaElement } {
  const traffic: Traffic = { listRequests: [], posted: [] };
  const apiBundle = createBoardApiClient({ baseUrl: "http://127.0.0.1:47131", getToken: () => "tok-1173", fetch: fakeBoardFetch(traffic) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const ignore = (): void => undefined;
  const composerProps = {
    locale: "zh-CN" as const, apiBundle, agent: agentFor(provider), viewingPreviousSession: false, isDisconnected: false,
    quotes: [], onRemoveQuote: ignore, onQuotesSent: ignore, onBackToCurrentSession: ignore, onOpenTerminalFallback: ignore,
    onMessageSent: ignore, onUnauthorized: ignore, onVersionMismatch: ignore,
  };
  render(<QueryClientProvider client={client}><MessageComposer {...composerProps} /></QueryClientProvider>);
  const textarea = screen.getByTestId("composer-textarea");
  if (!(textarea instanceof HTMLTextAreaElement)) throw new Error("composer-textarea is not a textarea");
  return { traffic, textarea };
}

function optionTexts(): readonly string[] {
  return screen.queryAllByRole("option").map((option) => option.textContent);
}

function showsName(option: HTMLElement, name: string): boolean {
  return within(option).queryAllByText(`/${name}`, { exact: true }).length > 0;
}

function optionFor(name: string): readonly string[] {
  return screen.queryAllByRole("option").filter((option) => showsName(option, name)).map((option) => option.textContent);
}

async function retype(textarea: HTMLTextAreaElement, text: string): Promise<void> {
  const user = userEvent.setup();
  await user.clear(textarea);
  await user.type(textarea, text);
}

describe.each<AgentProvider>(["agy", "claude_code"])("#1173 验收第 2 条：%s 对话的 / 选择器", (provider) => {
  it("占位文字提示可以用 /；敲 / 立即弹出全部候选，grill-me 只有一条且带「内置」角标", async () => {
    const { traffic, textarea } = mountComposer(provider);
    expect(textarea.getAttribute("placeholder") ?? "", "占位文字里应提示 /").toContain("/");
    await userEvent.setup().type(textarea, "/");
    await waitFor(() => {
      expect(screen.getByRole("listbox")).toBeTruthy();
      expect(optionTexts()).toHaveLength(LIST.length);
    });
    expect(traffic.listRequests.length, "应向后台要清单").toBeGreaterThan(0);
    const grill = optionFor("grill-me");
    expect(grill, "grill-me 只出现一次").toHaveLength(1);
    expect(grill[0], "grill-me 带「内置」角标").toContain("内置");
    expect(optionFor("compact-handoff")[0] ?? "", "自定义技能不带「内置」角标").not.toContain("内置");
  });

  it("同一套真模糊匹配：/pact 片段、/gwd 缩写、/压缩 简介都即时筛出目标", async () => {
    const { textarea } = mountComposer(provider);
    await retype(textarea, "/pact");
    await waitFor(() => {
      expect(optionFor("compact-handoff")).toHaveLength(1);
    });
    await retype(textarea, "/gwd");
    await waitFor(() => {
      expect(optionFor("grill-with-docs")).toHaveLength(1);
    });
    await retype(textarea, "/压缩");
    await waitFor(() => {
      expect(optionFor("compact-handoff")).toHaveLength(1);
    });
    await retype(textarea, "/compact");
    await waitFor(() => {
      const first = screen.queryAllByRole("option")[0];
      expect(first !== undefined && showsName(first, "compact"), "精确命中 compact 排第一").toBe(true);
    });
  });

  it("键盘选中后填进 /<名字> 和空格，补上参数回车整句发出", async () => {
    const { traffic, textarea } = mountComposer(provider);
    const user = userEvent.setup();
    await user.type(textarea, "/gwd");
    await waitFor(() => {
      expect(optionFor("grill-with-docs")).toHaveLength(1);
    });
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(screen.queryByRole("listbox")).toBeNull();
    });
    expect(textarea.value).toBe("/grill-with-docs ");
    await user.type(textarea, "登录页{Enter}");
    await waitFor(() => {
      expect(traffic.posted).toEqual(["/grill-with-docs 登录页"]);
    });
  });
});
