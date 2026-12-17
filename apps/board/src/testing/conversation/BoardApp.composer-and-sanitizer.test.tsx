// @vitest-environment happy-dom
import type {
  ConversationEvent,
  Segment3BoardEvent,
  TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import { createOwnerSendClient } from "../../conversation/composer/owner-send-client.ts";
import { BoardApp } from "../../BoardApp.tsx";
import {
  QueueStream,
  createFakeSeg3Fetch,
  createMemoryStorage,
  encodeUtf8Base64,
  makeSeg3BoardSnapshot,
  type FakeSeg3State,
} from "./board-conversation-test-fixture.ts";

function setupBoardForFixes(fakeState: FakeSeg3State) {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment3BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  const fakeFetch = createFakeSeg3Fetch(fakeState, convStream);
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: fakeFetch,
  });
  const ownerSendClient = createOwnerSendClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => credentialStore.read(),
    fetch: fakeFetch,
  });
  const eventAdapter: EventStreamAdapter = {
    subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)),
  };
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const screenAdapter: TerminalScreenStreamAdapter = {
    watchScreen: (...args) => Promise.resolve(screenStream.toIterable(args[1].signal)),
  };
  render(
    <BoardApp
      apiBundle={apiBundle}
      ownerSendClient={ownerSendClient}
      eventStreamAdapter={eventAdapter}
      conversationStreamAdapter={convAdapter}
      terminalScreenStreamAdapter={screenAdapter}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      now={() => Date.parse("2026-12-07T10:10:00.000Z")}
      locationHistory={{
        location: { pathname: "/", search: "", hash: "" },
        history: { replaceState: () => undefined },
      }}
    />,
  );
  boardStream.push(makeSeg3BoardSnapshot());
  return { boardStream, convStream, screenStream };
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

async function expandComposerProject(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  const sidebar = await screen.findByTestId("sidebar-project-list");
  const toggle = (await within(sidebar).findByTestId("project-row-repo:1111111111111111")).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  return sidebar;
}

it("blocks sending when an image upload failed and lets the owner retry uploading the preserved file", async () => {
  const user = userEvent.setup();
  const sendPayloads: unknown[] = [];
  const fakeState: FakeSeg3State = {
    sendAttempts: 1,
    interruptCalls: 0,
    markReadCalls: 0,
    uploadedImages: 0,
    failNextUploads: 1,
    sendPayloads,
  };
  setupBoardForFixes(fakeState);

  const sidebar = await expandComposerProject(user);
  await user.click(await within(sidebar).findByTestId("agent-open-m1:t1"));
  await waitFor(() => {
    expect(screen.getByText("All done!")).toBeTruthy();
  });

  await user.type(screen.getByTestId("composer-textarea"), "Look at this");
  const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "retry.png", {
    type: "image/png",
  });
  fireEvent.change(screen.getByTestId("composer-image-input"), {
    target: { files: [pngFile] },
  });

  await waitFor(() => {
    expect(screen.getByText("上传失败")).toBeTruthy();
  });
  expect(screen.getByTestId("composer-send-button").hasAttribute("disabled")).toBe(true);

  await user.click(screen.getByTestId("composer-image-retry-img-1"));
  await waitFor(() => {
    expect(fakeState.uploadedImages).toBe(2);
    expect(screen.getByText("retry.png")).toBeTruthy();
  });
  expect(screen.getByTestId("composer-send-button").hasAttribute("disabled")).toBe(false);

  await user.click(screen.getByTestId("composer-send-button"));
  await waitFor(() => {
    expect(sendPayloads).toHaveLength(1);
  });
  expect(sendPayloads[0]).toMatchObject({
    text: "Look at this",
    imageIds: ["img:1122334455667788"],
  });
});

it("keeps batch validation error visible when a later valid image is selected in the same batch", async () => {
  const user = userEvent.setup();
  const fakeState: FakeSeg3State = {
    sendAttempts: 0,
    interruptCalls: 0,
    markReadCalls: 0,
    uploadedImages: 0,
  };
  setupBoardForFixes(fakeState);

  const sidebar = await expandComposerProject(user);
  await user.click(await within(sidebar).findByTestId("agent-open-m1:t1"));
  await waitFor(() => {
    expect(screen.getByText("All done!")).toBeTruthy();
  });

  const invalidFile = new File(["plain"], "notes.txt", { type: "text/plain" });
  const validFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "ok.png", {
    type: "image/png",
  });
  fireEvent.change(screen.getByTestId("composer-image-input"), {
    target: { files: [invalidFile, validFile] },
  });

  await waitFor(() => {
    expect(fakeState.uploadedImages).toBe(1);
    expect(screen.getByText("ok.png")).toBeTruthy();
  });
  expect(screen.getByTestId("composer-error").textContent).toContain("PNG");
});

it("allows retrying image-only upload on 503 TERMINAL_NOT_READY via banner retry button", async () => {
  const user = userEvent.setup();
  const fakeState: FakeSeg3State = {
    sendAttempts: 1,
    interruptCalls: 0,
    markReadCalls: 0,
    uploadedImages: 0,
    failNextUploads: 1,
  };
  setupBoardForFixes(fakeState);

  const sidebar = await expandComposerProject(user);
  await user.click(await within(sidebar).findByTestId("agent-open-m1:t1"));
  await waitFor(() => {
    expect(screen.getByText("All done!")).toBeTruthy();
  });

  const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "only.png", {
    type: "image/png",
  });
  fireEvent.change(screen.getByTestId("composer-image-input"), {
    target: { files: [pngFile] },
  });

  await waitFor(() => {
    expect(screen.getByTestId("composer-retry-upload-button")).toBeTruthy();
  });
  expect(screen.getByTestId("composer-retry-upload-button").hasAttribute("disabled")).toBe(false);
  expect(screen.getByTestId("composer-send-button").hasAttribute("disabled")).toBe(true);

  await user.click(screen.getByTestId("composer-retry-upload-button"));
  await waitFor(() => {
    expect(fakeState.uploadedImages).toBe(2);
    expect(screen.getByText("only.png")).toBeTruthy();
  });
  expect(screen.getByTestId("composer-send-button").hasAttribute("disabled")).toBe(false);
});

it("renders live ANSI color and CR progress output in TerminalScreenView", async () => {
  const user = userEvent.setup();
  const fakeState: FakeSeg3State = {
    sendAttempts: 0,
    interruptCalls: 0,
    markReadCalls: 0,
    uploadedImages: 0,
  };
  const { screenStream } = setupBoardForFixes(fakeState);

  const overview = await expandComposerProject(user);
  await waitFor(() => {
    expect(within(overview).getByTestId("plain-terminals-toggle-repo:1111111111111111")).toBeTruthy();
  });
  await user.click(within(overview).getByTestId("plain-terminals-toggle-repo:1111111111111111"));
  await user.click(within(overview).getByRole("button", { name: "查看终端 dev-shell 的画面" }));

  const output = "\u001b[31mERROR\u001b[0m: ok\r\nProgress 10%\rProgress 100%\r\n";
  screenStream.push({ kind: "init", cols: 80, rows: 10 });
  screenStream.push({ kind: "output", data: encodeUtf8Base64(output) });

  await waitFor(() => {
    const rendered = screen.getByTestId("terminal-live-screen").textContent;
    expect(rendered).toContain("ERROR: ok");
    expect(rendered).toContain("Progress 100%");
    expect(rendered).not.toContain("Progress 10%");
  });
});

function setComposerViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 800 }]);
}

it("preserves ConversationView instance and composer draft text without unmounting across the 1024px breakpoint", async () => {
  setComposerViewportWidth(1440);
  const user = userEvent.setup();
  try {
    setupBoardForFixes({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 });
    const sidebar = await expandComposerProject(user);
    await user.click(await within(sidebar).findByTestId("agent-open-m1:t1"));
    await waitFor(() => { expect(screen.getByText("All done!")).toBeTruthy(); });

    const initialTextarea = screen.getByTestId("composer-textarea");
    await user.type(initialTextarea, "跨断点保留草稿");
    expect(Reflect.get(initialTextarea, "value")).toBe("跨断点保留草稿");
    expect(screen.queryByTestId("mobile-drawer-trigger")).toBeNull();

    for (const width of [900, 390, 1440]) {
      setComposerViewportWidth(width);
      await waitFor(() => {
        expect(screen.queryByTestId("mobile-drawer-trigger") !== null).toBe(width < 1024);
      });
      expect(screen.getByTestId("composer-textarea")).toBe(initialTextarea);
      expect(Reflect.get(screen.getByTestId("composer-textarea"), "value")).toBe("跨断点保留草稿");
    }
  } finally {
    setComposerViewportWidth(1024);
  }
});
