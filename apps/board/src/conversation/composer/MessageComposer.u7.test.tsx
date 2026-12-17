// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  parseJson,
  type AgentStatus,
  type AgentSummary,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createBoardApiClient, type BoardApiClientBundle } from "../../shared/api/api-client.ts";
import type { ComposerQuote } from "./composer-quote-format.ts";
import { MessageComposer } from "./MessageComposer.tsx";
import type { OwnerSendClient } from "./owner-send-client.ts";

afterEach(cleanup);

function makeAgent(
  status: AgentStatus = "working",
  overrides: Readonly<Record<string, unknown>> = {},
): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:1111111111111111",
    name: "u7-worker",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status,
    waitingKind: status === "waiting" ? "approval" : null,
    statusSince: "2026-12-10T09:00:00.000Z",
    activity: null,
    turnSeq: 1,
    ...overrides,
  });
}

const jsonRes = (body: unknown, status = 200): Promise<Response> =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );

interface HarnessOptions {
  readonly locale?: Locale;
  readonly agent?: AgentSummary | null;
  readonly viewingPreviousSession?: boolean;
  readonly quotes?: readonly ComposerQuote[];
  readonly failInterrupt?: boolean;
  readonly holdInterrupt?: Promise<void>;
}

function createU7ApiBundle(
  initial: HarnessOptions,
  interruptPayloads: unknown[],
): BoardApiClientBundle {
  let uploadedCount = 0;
  return createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(req.url).pathname);
      if (path.endsWith("/slash-commands")) {
        return jsonRes({
          supported: true,
          fetchedAt: "2026-12-10T09:00:00.000Z",
          commands: [
            { name: "grilling", description: "Grill changes", argumentHint: null, aliases: [], builtin: false },
            { name: "compact", description: "Compact context", argumentHint: null, aliases: [], builtin: true },
          ],
        });
      }
      if (req.method === "POST" && path.endsWith("/images")) {
        uploadedCount += 1;
        return jsonRes({
          imageId: `img:000000000000000${String(uploadedCount)}`,
          agentId: "m1:t1",
          mimeType: "image/png",
          sizeBytes: 4,
          expiresAt: "2026-12-10T10:00:00.000Z",
        });
      }
      if (req.method === "POST" && path.endsWith("/interrupt")) {
        interruptPayloads.push(parseJson(await req.text(), z.unknown()));
        if (initial.holdInterrupt !== undefined) await initial.holdInterrupt;
        if (initial.failInterrupt === true) {
          return jsonRes(
            {
              defined: true, status: 409, code: "AGENT_NOT_RUNNING", message: "AGENT_NOT_RUNNING",
              data: { params: { agentId: "m1:t1" }, retryable: false, aiHint: "agent_not_running" },
            },
            409,
          );
        }
        return jsonRes({ agentId: "m1:t1", outcome: "interrupted", status: "idle", interruptedAt: "2026-12-10T09:01:00.000Z" });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
}

function renderU7Composer(initial: HarnessOptions = {}) {
  const interruptPayloads: unknown[] = [];
  const sessionSwitchBus = new EventTarget();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const apiBundle = createU7ApiBundle(initial, interruptPayloads);
  const ownerSendClient: OwnerSendClient = {
    sendMessage: (req) =>
      Promise.resolve({
        messageId: "msg:111122223333",
        agentId: req.agentId,
        deliveryState: "queued",
        sentAt: "2026-12-10T09:00:30.000Z",
        imageCount: req.imageIds?.length ?? 0,
      }),
  };

  const build = (opts: HarnessOptions) => (
    <QueryClientProvider client={queryClient}>
      <MessageComposer
        locale={opts.locale ?? "zh-CN"}
        apiBundle={apiBundle}
        ownerSendClient={ownerSendClient}
        agent={opts.agent === undefined ? makeAgent("working") : opts.agent}
        viewingPreviousSession={opts.viewingPreviousSession === true}
        sessionSwitchBus={sessionSwitchBus}
        quotes={opts.quotes ?? []}
        onRemoveQuote={() => undefined}
        onQuotesSent={() => undefined}
        onBackToCurrentSession={() => undefined}
        onOpenTerminalFallback={() => undefined}
        onMessageSent={() => undefined}
        onUnauthorized={() => undefined}
        onVersionMismatch={() => undefined}
      />
    </QueryClientProvider>
  );

  const view = render(build(initial));
  return {
    interruptPayloads,
    sessionSwitchBus,
    rerenderWith: (next: HarnessOptions): void => {
      view.rerender(build(next));
    },
  };
}

it("renders two-item plus menu, returns focus on Escape, opens slash skill picker on Choose skill, and attaches images", async () => {
  const user = userEvent.setup();
  renderU7Composer({ locale: "zh-CN" });

  expect(screen.queryByTestId("composer-working-hint")).toBeNull();
  const plusBtn = screen.getByTestId("composer-plus-button");
  await user.click(plusBtn);

  const items = await screen.findAllByRole("menuitem");
  expect(items).toHaveLength(2);
  expect(items[0]?.textContent).toBe("加图片");
  expect(items[1]?.textContent).toBe("选技能/");

  await user.keyboard("{Escape}");
  await waitFor(() => {
    expect(screen.queryByRole("menu")).toBeNull();
  });
  expect(document.activeElement).toBe(plusBtn);

  await user.click(plusBtn);
  await user.click(await screen.findByTestId("composer-plus-choose-skill"));
  await waitFor(() => {
    expect(screen.queryByRole("menu")).toBeNull();
  });
  const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
  expect(textarea.value).toBe("/");
  expect(document.activeElement).toBe(textarea);
  const listbox = await screen.findByRole("listbox");
  await waitFor(() => {
    expect(listbox.textContent).toContain("/grilling");
  });

  await user.keyboard("{Escape}");
  await waitFor(() => {
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  await user.click(plusBtn);
  await user.click(await screen.findByTestId("composer-plus-choose-skill"));
  expect(await screen.findByRole("listbox")).toBeTruthy();

  const inputClickSpy = vi.spyOn(screen.getByTestId<HTMLInputElement>("composer-image-input"), "click");
  await user.click(plusBtn);
  await user.click(await screen.findByTestId("composer-plus-add-image"));
  expect(inputClickSpy).toHaveBeenCalledTimes(1);

  const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "u7-unit.png", { type: "image/png" });
  fireEvent.change(screen.getByTestId("composer-image-input"), { target: { files: [png] } });
  await waitFor(() => {
    expect(screen.getByText("u7-unit.png")).toBeTruthy();
  });
});

it("switches the single right button between stop and send across typing, quotes, statuses, and lock states", async () => {
  const user = userEvent.setup();
  const { rerenderWith } = renderU7Composer({ locale: "en", agent: makeAgent("working") });

  expect(screen.getByTestId("stop-agent-button")).toBeTruthy();
  expect(screen.queryByTestId("composer-send-button")).toBeNull();

  const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
  await user.type(textarea, " ");
  expect(screen.queryByTestId("stop-agent-button")).toBeNull();
  expect(screen.getByTestId<HTMLButtonElement>("composer-send-button").disabled).toBe(true);

  await user.type(textarea, "a");
  expect(screen.getByTestId<HTMLButtonElement>("composer-send-button").disabled).toBe(false);

  await user.clear(textarea);
  expect(screen.getByTestId("stop-agent-button")).toBeTruthy();
  expect(screen.queryByTestId("composer-send-button")).toBeNull();

  rerenderWith({ locale: "en", agent: makeAgent("working"), quotes: [{ text: "quoted", fromCode: false }] });
  expect(screen.queryByTestId("stop-agent-button")).toBeNull();
  expect(screen.getByTestId<HTMLButtonElement>("composer-send-button").disabled).toBe(false);

  rerenderWith({ locale: "en", agent: makeAgent("working"), viewingPreviousSession: true });
  expect(screen.queryByTestId("stop-agent-button")).toBeNull();
  expect(screen.getByTestId<HTMLButtonElement>("composer-send-button").disabled).toBe(true);

  for (const status of ["idle", "new_reply", "waiting", "error"] as const) {
    rerenderWith({ locale: "en", agent: makeAgent(status) });
    expect(screen.queryByTestId("stop-agent-button")).toBeNull();
    expect(screen.getByTestId<HTMLButtonElement>("composer-send-button").disabled).toBe(true);
  }
});

it("opens bottom stop AlertDialog, cancels on Cancel/Escape, submits once on confirm, and auto-closes/dismisses feedback", async () => {
  const user = userEvent.setup();
  let releaseHold = (): void => undefined;
  const holdInterrupt = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  const { interruptPayloads, sessionSwitchBus, rerenderWith } = renderU7Composer({
    locale: "zh-CN",
    agent: makeAgent("working"),
    holdInterrupt,
  });

  await user.click(screen.getByTestId("stop-agent-button"));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("确认叫停 u7-worker？");
  expect(dialog.textContent).toContain("这会发送停止按键，不会杀掉进程。");

  await user.click(screen.getByTestId("stop-cancel-button"));
  await waitFor(() => {
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
  expect(interruptPayloads).toHaveLength(0);

  await user.click(screen.getByTestId("stop-agent-button"));
  await screen.findByRole("alertdialog");
  await user.keyboard("{Escape}");
  await waitFor(() => {
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
  expect(interruptPayloads).toHaveLength(0);

  await user.click(screen.getByTestId("stop-agent-button"));
  await screen.findByRole("alertdialog");
  rerenderWith({ locale: "zh-CN", agent: makeAgent("working", { id: "m1:t2", terminalId: "m1:t2", name: "other-ai" }) });
  await waitFor(() => {
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  rerenderWith({ locale: "zh-CN", agent: makeAgent("working") });
  await user.click(screen.getByTestId("stop-agent-button"));
  const confirmBtn = await screen.findByTestId<HTMLButtonElement>("stop-confirm-button");
  await user.click(confirmBtn);
  await waitFor(() => {
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByTestId<HTMLButtonElement>("stop-agent-button").disabled).toBe(true);
  });
  await user.click(screen.getByTestId("stop-agent-button"));
  expect(interruptPayloads).toHaveLength(1);
  expect(interruptPayloads[0]).toEqual({ confirmed: true });

  releaseHold();
  await waitFor(() => {
    expect(screen.getByTestId<HTMLButtonElement>("stop-agent-button").disabled).toBe(false);
    expect(screen.getByTestId("stop-outcome").textContent).toContain("已发送叫停按键");
  });

  sessionSwitchBus.dispatchEvent(new Event("switch"));
  await waitFor(() => {
    expect(screen.queryByTestId("stop-outcome")).toBeNull();
  });
});

it("renders stop-error alert when interrupt fails and dismisses it on textarea focus", async () => {
  const user = userEvent.setup();
  renderU7Composer({ locale: "en", agent: makeAgent("working"), failInterrupt: true });

  await user.click(screen.getByTestId("stop-agent-button"));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("Stop u7-worker?");
  expect(dialog.textContent).toContain("This sends an interrupt key without killing the process.");

  await user.click(screen.getByTestId("stop-confirm-button"));
  const errEl = await screen.findByTestId("stop-error");
  expect(errEl.textContent).toContain("▲");

  screen.getByTestId("composer-textarea").focus();
  await waitFor(() => {
    expect(screen.queryByTestId("stop-error")).toBeNull();
  });
});
