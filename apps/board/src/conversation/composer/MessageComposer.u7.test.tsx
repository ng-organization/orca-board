// @vitest-environment happy-dom
import { AgentSummarySchema, parseJson, type AgentStatus, type AgentSummary } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createBoardApiClient, type BoardApiClientBundle } from "../../shared/api/api-client.ts";
import type { ComposerQuote } from "./composer-quote-format.ts";
import { MessageComposer } from "./MessageComposer.tsx";

afterEach(cleanup);

function makeAgent(status: AgentStatus = "working", overrides: Readonly<Record<string, unknown>> = {}): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
    projectId: "repo:1111111111111111", name: "u7-worker", parentTerminalId: null,
    roleLabel: null, groupLabel: null, provider: "claude_code", status,
    waitingKind: status === "waiting" ? "approval" : null,
    statusSince: "2026-12-10T09:00:00.000Z", activity: null, turnSeq: 1,
    ...overrides,
  });
}

const jsonRes = (body: unknown, status = 200): Promise<Response> =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

interface HarnessOptions {
  readonly locale?: Locale;
  readonly agent?: AgentSummary | null;
  readonly viewingPreviousSession?: boolean;
  readonly quotes?: readonly ComposerQuote[];
  readonly failInterrupt?: boolean;
  readonly holdInterrupt?: Promise<void>;
}

function createU7ApiBundle(initial: HarnessOptions, interruptPayloads: unknown[]): BoardApiClientBundle {
  let uploadedCount = 0;
  return createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(req.url).pathname);
      if (path.endsWith("/slash-commands")) {
        return jsonRes({
          supported: true, fetchedAt: "2026-12-10T09:00:00.000Z",
          commands: [
            { name: "grilling", description: "Grill changes", argumentHint: null, aliases: [], builtin: false },
            { name: "compact", description: "Compact context", argumentHint: null, aliases: [], builtin: true },
          ],
        });
      }
      if (req.method === "POST" && path.endsWith("/images")) {
        uploadedCount += 1;
        return jsonRes({
          imageId: `img:000000000000000${String(uploadedCount)}`, agentId: "m1:t1",
          mimeType: "image/png", sizeBytes: 4, expiresAt: "2026-12-10T10:00:00.000Z",
        });
      }
      if (req.method === "POST" && path.endsWith("/messages")) {
        const body = parseJson(await req.text(), z.looseObject({ imageIds: z.array(z.string()).optional() }));
        return jsonRes({
          messageId: "msg:111122223333", agentId: "m1:t1", deliveryState: "queued",
          sentAt: "2026-12-10T09:00:30.000Z", imageCount: body.imageIds?.length ?? 0,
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
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const apiBundle = createU7ApiBundle(initial, interruptPayloads);

  const build = (opts: HarnessOptions) => (
    <QueryClientProvider client={queryClient}>
      <MessageComposer
        locale={opts.locale ?? "zh-CN"} apiBundle={apiBundle}
        agent={opts.agent === undefined ? makeAgent("working") : opts.agent}
        viewingPreviousSession={opts.viewingPreviousSession === true}
        sessionSwitchBus={sessionSwitchBus} quotes={opts.quotes ?? []}
        onRemoveQuote={() => undefined} onQuotesSent={() => undefined}
        onBackToCurrentSession={() => undefined} onOpenTerminalFallback={() => undefined}
        onMessageSent={() => undefined} onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
      />
    </QueryClientProvider>
  );

  const view = render(build(initial));
  return { interruptPayloads, sessionSwitchBus, rerenderWith: (next: HarnessOptions): void => { view.rerender(build(next)); } };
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
  await waitFor(() => { expect(screen.queryByRole("menu")).toBeNull(); });
  expect(document.activeElement).toBe(plusBtn);

  await user.click(plusBtn);
  await user.click(await screen.findByTestId("composer-plus-choose-skill"));
  await waitFor(() => { expect(screen.queryByRole("menu")).toBeNull(); });
  const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
  expect(textarea.value).toBe("/");
  expect(document.activeElement).toBe(textarea);
  const listbox = await screen.findByRole("listbox");
  await waitFor(() => { expect(listbox.textContent).toContain("/grilling"); });

  await user.keyboard("{Escape}");
  await waitFor(() => { expect(screen.queryByRole("listbox")).toBeNull(); });

  await user.click(plusBtn);
  await user.click(await screen.findByTestId("composer-plus-choose-skill"));
  expect(await screen.findByRole("listbox")).toBeTruthy();

  const inputClickSpy = vi.spyOn(screen.getByTestId<HTMLInputElement>("composer-image-input"), "click");
  await user.click(plusBtn);
  await user.click(await screen.findByTestId("composer-plus-add-image"));
  expect(inputClickSpy).toHaveBeenCalledTimes(1);

  const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "u7-unit.png", { type: "image/png" });
  fireEvent.change(screen.getByTestId("composer-image-input"), { target: { files: [png] } });
  await waitFor(() => { expect(screen.getByText("u7-unit.png")).toBeTruthy(); });
});

it("disables Choose skill for non-Claude agents and preserves drafts containing whitespace on Claude agents", async () => {
  const user = userEvent.setup();
  const { rerenderWith } = renderU7Composer({ locale: "zh-CN", agent: makeAgent("working", { provider: "codex" }) });

  await user.click(screen.getByTestId("composer-plus-button"));
  const codexSkillItem = await screen.findByTestId("composer-plus-choose-skill");
  expect(codexSkillItem.getAttribute("aria-disabled")).toBe("true");
  expect(codexSkillItem.hasAttribute("data-disabled")).toBe(true);
  expect(screen.getByTestId("composer-plus-add-image").getAttribute("aria-disabled")).not.toBe("true");
  await user.click(codexSkillItem);
  const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
  expect(textarea.value).toBe("");
  expect(screen.queryByRole("listbox")).toBeNull();
  await user.keyboard("{Escape}");

  rerenderWith({ locale: "zh-CN", agent: makeAgent("working", { provider: "agy" }) });
  await user.click(screen.getByTestId("composer-plus-button"));
  expect((await screen.findByTestId("composer-plus-choose-skill")).getAttribute("aria-disabled")).toBe("true");
  await user.keyboard("{Escape}");

  rerenderWith({ locale: "zh-CN", agent: makeAgent("working", { provider: "claude_code" }) });
  await user.type(textarea, "gri");
  await user.click(screen.getByTestId("composer-plus-button"));
  await user.click(await screen.findByTestId("composer-plus-choose-skill"));
  expect(textarea.value).toBe("/gri");
  await waitFor(() => { expect(screen.getByRole("listbox").textContent).toContain("/grilling"); });

  await user.clear(textarea);
  await user.type(textarea, "保留这段 带空格的草稿");
  await user.click(screen.getByTestId("composer-plus-button"));
  await user.click(await screen.findByTestId("composer-plus-choose-skill"));
  await waitFor(() => { expect(screen.queryByRole("menu")).toBeNull(); });
  expect(textarea.value).toBe("保留这段 带空格的草稿");
  expect(document.activeElement).toBe(textarea);
  expect(textarea.selectionStart).toBe(0);
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("switches the single right button across image-only attachments, typing, quotes, unreported, and lock states", async () => {
  const user = userEvent.setup();
  const { rerenderWith } = renderU7Composer({ locale: "en", agent: makeAgent("working") });

  expect(screen.getByTestId("stop-agent-button")).toBeTruthy();
  expect(screen.queryByTestId("composer-send-button")).toBeNull();

  const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "only-img.png", { type: "image/png" });
  fireEvent.change(screen.getByTestId("composer-image-input"), { target: { files: [png] } });
  expect(screen.queryByTestId("stop-agent-button")).toBeNull();
  await waitFor(() => {
    expect(screen.getByText("only-img.png")).toBeTruthy();
    expect(screen.getByTestId<HTMLButtonElement>("composer-send-button").disabled).toBe(false);
  });
  await user.click(screen.getByRole("button", { name: "Remove image only-img.png" }));
  expect(screen.getByTestId("stop-agent-button")).toBeTruthy();

  const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
  await user.type(textarea, " ");
  expect(screen.queryByTestId("stop-agent-button")).toBeNull();
  expect(screen.getByTestId<HTMLButtonElement>("composer-send-button").disabled).toBe(true);
  await user.type(textarea, "a");
  expect(screen.getByTestId<HTMLButtonElement>("composer-send-button").disabled).toBe(false);
  await user.clear(textarea);
  expect(screen.getByTestId("stop-agent-button")).toBeTruthy();

  rerenderWith({ locale: "en", agent: makeAgent("working"), quotes: [{ text: "quoted", fromCode: false }] });
  expect(screen.queryByTestId("stop-agent-button")).toBeNull();
  expect(screen.getByTestId<HTMLButtonElement>("composer-send-button").disabled).toBe(false);

  rerenderWith({ locale: "en", agent: makeAgent("working"), viewingPreviousSession: true });
  expect(screen.queryByTestId("stop-agent-button")).toBeNull();
  expect(screen.queryByTestId("composer-send-button")).toBeNull();
  expect(screen.queryByTestId("composer-textarea")).toBeNull();
  expect(screen.getByTestId("composer-lock-banner")).toBeTruthy();

  for (const status of ["idle", "new_reply"] as const) {
    rerenderWith({ locale: "en", agent: makeAgent(status) });
    expect(screen.queryByTestId("composer-lock-banner")).toBeNull();
    expect(screen.queryByTestId("stop-agent-button")).toBeNull();
    expect(screen.getByTestId<HTMLButtonElement>("composer-send-button").disabled).toBe(true);
  }
  for (const status of ["waiting", "error", "unreported"] as const) {
    rerenderWith({ locale: "en", agent: makeAgent(status) });
    expect(screen.queryByTestId("stop-agent-button")).toBeNull();
    expect(screen.queryByTestId("composer-send-button")).toBeNull();
    expect(screen.queryByTestId("composer-textarea")).toBeNull();
    expect(screen.getByTestId("composer-lock-banner")).toBeTruthy();
  }
});

it("opens bottom stop AlertDialog, cancels on Cancel/Escape, and renders/dismisses stop-error on failure", async () => {
  const user = userEvent.setup();
  const { interruptPayloads, rerenderWith } = renderU7Composer({ locale: "en", agent: makeAgent("working"), failInterrupt: true });

  await user.click(screen.getByTestId("stop-agent-button"));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain("Stop u7-worker?");
  expect(dialog.textContent).toContain("This sends an interrupt key without killing the process.");

  await user.click(screen.getByTestId("stop-cancel-button"));
  await waitFor(() => { expect(screen.queryByRole("alertdialog")).toBeNull(); });
  expect(interruptPayloads).toHaveLength(0);

  await user.click(screen.getByTestId("stop-agent-button"));
  await screen.findByRole("alertdialog");
  await user.keyboard("{Escape}");
  await waitFor(() => { expect(screen.queryByRole("alertdialog")).toBeNull(); });
  expect(interruptPayloads).toHaveLength(0);

  await user.click(screen.getByTestId("stop-agent-button"));
  await screen.findByRole("alertdialog");
  rerenderWith({ locale: "en", agent: makeAgent("working", { id: "m1:t2", terminalId: "m1:t2", name: "other" }) });
  await waitFor(() => { expect(screen.queryByRole("alertdialog")).toBeNull(); });

  rerenderWith({ locale: "en", agent: makeAgent("working"), failInterrupt: true });
  await user.click(screen.getByTestId("stop-agent-button"));
  await user.click(await screen.findByTestId("stop-confirm-button"));
  const errEl = await screen.findByTestId("stop-error");
  expect(errEl.textContent).toContain("▲");
  expect(interruptPayloads).toEqual([{ confirmed: true }]);

  screen.getByTestId("composer-textarea").focus();
  await waitFor(() => { expect(screen.queryByTestId("stop-error")).toBeNull(); });
});
