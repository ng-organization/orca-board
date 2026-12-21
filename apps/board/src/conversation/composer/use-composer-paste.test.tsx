// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  MAX_IMAGES_PER_MESSAGE,
  type AgentStatus,
  type AgentSummary,
} from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { MessageComposer } from "./MessageComposer.tsx";
import { useComposerDraft } from "./use-composer.ts";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function textItem(text: string): ClipboardItem {
  return {
    types: ["text/plain"],
    presentationStyle: "unspecified",
    getType: () => Promise.resolve(new Blob([text], { type: "text/plain" })),
  };
}

function pngItem(): ClipboardItem {
  return {
    types: ["image/png"],
    presentationStyle: "unspecified",
    getType: () => Promise.resolve(new Blob([PNG_BYTES], { type: "image/png" })),
  };
}

function makeAgent(id: "m1:t1" | "m1:t2", status: AgentStatus = "idle"): AgentSummary {
  return AgentSummarySchema.parse({
    id,
    terminalId: id,
    machineCode: "m1",
    machineLabel: null,
    projectId: "repo:3333333333333333",
    name: `paste-ai-${id}`,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "codex",
    status,
    waitingKind: status === "waiting" ? "approval" : null,
    statusSince: "2026-12-20T09:00:00.000Z",
    activity: null,
    turnSeq: 1,
  });
}

function installDeferredClipboard(queue: readonly Deferred<ClipboardItem[]>[]): void {
  let callIndex = 0;
  Object.defineProperty(window.navigator, "clipboard", {
    configurable: true,
    get: () => ({
      read: () => {
        const next = queue[callIndex];
        callIndex += 1;
        return next !== undefined ? next.promise : Promise.resolve([]);
      },
      readText: () => Promise.resolve(""),
    }),
  });
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

interface HarnessProps {
  readonly agent: AgentSummary | null;
  readonly viewingPreviousSession?: boolean;
  readonly isDisconnected?: boolean;
  readonly uploadCalls: string[];
}

function DraftBackedComposer(props: HarnessProps) {
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-paste-race",
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(req.url).pathname);
      if (req.method === "POST" && path.endsWith("/images")) {
        props.uploadCalls.push(path);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              imageId: `img:race${String(props.uploadCalls.length).padStart(8, "0")}`,
              agentId: props.agent?.id ?? "m1:t1",
              mimeType: "image/png",
              sizeBytes: PNG_BYTES.byteLength,
              expiresAt: "2026-12-20T10:00:00.000Z",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    },
  });
  const noop = (): void => undefined;
  const draft = useComposerDraft({ apiBundle, onUnauthorized: noop, onVersionMismatch: noop });
  return (
    <MessageComposer
      locale="zh-CN"
      apiBundle={apiBundle}
      agent={props.agent}
      viewingPreviousSession={props.viewingPreviousSession === true}
      isDisconnected={props.isDisconnected === true}
      draft={draft}
      quotes={[]}
      onRemoveQuote={noop}
      onQuotesSent={noop}
      onBackToCurrentSession={noop}
      onOpenTerminalFallback={noop}
      onMessageSent={noop}
      onUnauthorized={noop}
      onVersionMismatch={noop}
    />
  );
}

function mountRaceComposer(initial: Omit<HarnessProps, "uploadCalls">) {
  const uploadCalls: string[] = [];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const build = (p: Omit<HarnessProps, "uploadCalls">) => (
    <QueryClientProvider client={queryClient}>
      <DraftBackedComposer {...p} uploadCalls={uploadCalls} />
    </QueryClientProvider>
  );
  const view = render(build(initial));
  return {
    uploadCalls,
    rerender: (next: Omit<HarnessProps, "uploadCalls">) => { view.rerender(build(next)); },
  };
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window.navigator, "clipboard");
});

it("drops in-flight text and image paste results if ComposerInputBar unmounts into lock banner before resolution", async () => {
  const user = userEvent.setup();
  const pendingText = createDeferred<ClipboardItem[]>();
  const pendingImage = createDeferred<ClipboardItem[]>();
  installDeferredClipboard([pendingText, pendingImage]);

  const { uploadCalls, rerender } = mountRaceComposer({ agent: makeAgent("m1:t1", "idle") });
  await user.type(screen.getByTestId("composer-textarea"), "keep-me");
  await user.click(screen.getByRole("button", { name: "粘贴剪贴板内容" }));

  // Approval card / lock banner replaces ComposerInputBar while clipboard read is pending.
  rerender({ agent: makeAgent("m1:t1", "waiting") });
  expect(screen.getByTestId("composer-lock-banner")).toBeTruthy();

  pendingText.resolve([textItem("late-text")]);
  await flushMicrotasks();

  // Remounting composer should keep original draft untouched.
  rerender({ agent: makeAgent("m1:t1", "idle") });
  expect(screen.getByTestId<HTMLTextAreaElement>("composer-textarea").value).toBe("keep-me");

  // Trigger image paste, then unmount via viewingPreviousSession before resolution.
  await user.click(screen.getByRole("button", { name: "粘贴剪贴板内容" }));
  rerender({ agent: makeAgent("m1:t1", "idle"), viewingPreviousSession: true });
  expect(screen.getByTestId("composer-lock-banner")).toBeTruthy();

  pendingImage.resolve([pngItem()]);
  await flushMicrotasks();
  expect(uploadCalls).toEqual([]);
});

it("drops in-flight paste results when switching AI (even if switching back) or becoming disabled", async () => {
  const user = userEvent.setup();
  const switchPending = createDeferred<ClipboardItem[]>();
  const disabledPending = createDeferred<ClipboardItem[]>();
  installDeferredClipboard([switchPending, disabledPending]);

  const { uploadCalls, rerender } = mountRaceComposer({ agent: makeAgent("m1:t1", "idle") });
  await user.type(screen.getByTestId("composer-textarea"), "draft-a");
  await user.click(screen.getByRole("button", { name: "粘贴剪贴板内容" }));

  // Switch to another agent and back before the old promise resolves.
  rerender({ agent: makeAgent("m1:t2", "idle") });
  rerender({ agent: makeAgent("m1:t1", "idle") });
  switchPending.resolve([pngItem()]);
  await flushMicrotasks();
  expect(uploadCalls).toEqual([]);

  // Disconnect while paste is in flight, then resolve.
  await user.click(screen.getByRole("button", { name: "粘贴剪贴板内容" }));
  rerender({ agent: makeAgent("m1:t1", "idle"), isDisconnected: true });
  disabledPending.resolve([textItem("should-drop")]);
  await flushMicrotasks();
  expect(screen.getByTestId<HTMLTextAreaElement>("composer-textarea").value).toBe("draft-a");
});

it("uses latest state/closures when resolving and supersedes older slow paste requests", async () => {
  const user = userEvent.setup();
  const slowFirst = createDeferred<ClipboardItem[]>();
  const fastSecond = createDeferred<ClipboardItem[]>();
  installDeferredClipboard([slowFirst, fastSecond]);

  mountRaceComposer({ agent: makeAgent("m1:t1", "idle") });
  const field = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
  await user.type(field, "base");

  await user.click(screen.getByRole("button", { name: "粘贴剪贴板内容" }));
  await user.click(screen.getByRole("button", { name: "粘贴剪贴板内容" }));

  fastSecond.resolve([textItem("-new")]);
  await waitFor(() => { expect(field.value).toBe("base-new"); });

  slowFirst.resolve([textItem("-stale")]);
  await flushMicrotasks();
  expect(field.value).toBe("base-new");
});

it("appends pasted text to the end of an existing draft after remounting without focusing textarea first", async () => {
  const user = userEvent.setup();
  const pasteDeferred = createDeferred<ClipboardItem[]>();
  installDeferredClipboard([pasteDeferred]);

  const { rerender } = mountRaceComposer({ agent: makeAgent("m1:t1", "idle") });
  await user.type(screen.getByTestId("composer-textarea"), "已有草稿");

  // Unmount ComposerInputBar via lock banner, then remount with the persisted draft.
  rerender({ agent: makeAgent("m1:t1", "waiting") });
  rerender({ agent: makeAgent("m1:t1", "idle") });

  // Click Paste immediately without focusing or selecting in the remounted textarea.
  await user.click(screen.getByRole("button", { name: "粘贴剪贴板内容" }));
  pasteDeferred.resolve([textItem("，续写内容")]);

  await waitFor(() => {
    const field = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
    expect(field.value).toBe("已有草稿，续写内容");
    expect(field.selectionStart).toBe("已有草稿，续写内容".length);
  });
});

it("uses latest addFiles closure so pending image paste respects MAX_IMAGES_PER_MESSAGE cap", async () => {
  const user = userEvent.setup();
  const pendingImage = createDeferred<ClipboardItem[]>();
  installDeferredClipboard([pendingImage]);

  const { uploadCalls } = mountRaceComposer({ agent: makeAgent("m1:t1", "idle") });
  await user.click(screen.getByRole("button", { name: "粘贴剪贴板内容" }));

  // Fill up the image queue to the cap while the clipboard read is still pending.
  const capFiles = [...Array(MAX_IMAGES_PER_MESSAGE).keys()].map(
    (idx) => new File([PNG_BYTES], `cap-${String(idx + 1)}.png`, { type: "image/png" }),
  );
  fireEvent.change(screen.getByTestId("composer-image-input"), { target: { files: capFiles } });
  await waitFor(() => { expect(uploadCalls).toHaveLength(MAX_IMAGES_PER_MESSAGE); });

  pendingImage.resolve([pngItem()]);
  await flushMicrotasks();
  expect(uploadCalls).toHaveLength(MAX_IMAGES_PER_MESSAGE);
});

it("keeps hidden file input out of keyboard Tab order via tabIndex=-1", () => {
  const warnSpy = vi.spyOn(console, "error");
  mountRaceComposer({ agent: makeAgent("m1:t1", "idle") });
  const fileInput = screen.getByTestId<HTMLInputElement>("composer-image-input");
  expect(fileInput.tabIndex).toBe(-1);
  expect(warnSpy).not.toHaveBeenCalled();
  warnSpy.mockRestore();
});
