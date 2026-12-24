// 整页重开保住未发草稿（#1772）共用测试夹具：切换对话、选区引用、传图、四种存储全量转储与界面文字规范校验。
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect, onTestFinished, vi } from "vitest";
import { findTextNode, selectSubstring } from "../../conversation/messages/quote-selection-test-fixture.tsx";
import { flushCrossThreadMessages } from "./board-alerts-browser-test-fixture.ts";
import type { AgentSpec } from "./board-alerts-data-test-fixture.ts";
import { tap, type ConnectedBoardScene } from "./board-alerts-render-test-fixture.tsx";
import { dumpCacheEntries } from "./board-alerts-service-worker-test-fixture.ts";

export const DROPPED_IMAGES_NOTICE_TEST_ID = "composer-dropped-images-notice";

const CJK_CHAR_RE = /\p{Script=Han}/u;
const MISSING_CJK_ASCII_SPACE_RE = /(?:\p{Script=Han}[A-Za-z0-9]|[A-Za-z0-9]\p{Script=Han})/u;
const RAW_I18N_KEY_RE = /^[a-z]+(?:_[a-z]+)*\.[a-z_.]+$/u;

export async function expectOpenConversation(spec: AgentSpec): Promise<void> {
  await waitFor(() => {
    expect(screen.getByTestId("conversation-view").textContent).toContain(spec.name);
  });
}

export async function tapSwitchAgent(spec: AgentSpec): Promise<void> {
  const user = userEvent.setup();
  const drawerBtn = screen.queryByTestId("mobile-drawer-trigger");
  if (drawerBtn !== null) await tap(user, drawerBtn);
  const scope = drawerBtn !== null ? await screen.findByRole("dialog") : document.body;
  const toggle = (await within(scope).findByTestId(`project-row-${spec.project.id}`)).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await tap(user, toggle);
  await tap(user, await within(scope).findByTestId(`agent-open-${spec.id}`));
  await expectOpenConversation(spec);
}

export async function findEnabledComposer(): Promise<HTMLTextAreaElement> {
  return waitFor(() => {
    const el = screen.getByTestId("composer-textarea");
    if (!(el instanceof HTMLTextAreaElement)) throw new Error("composer-textarea must be a textarea");
    expect(el.disabled).toBe(false);
    return el;
  });
}

export async function typeAndFlushComposer(text: string): Promise<HTMLTextAreaElement> {
  const box = await findEnabledComposer();
  fireEvent.change(box, { target: { value: text } });
  await act(async () => { await flushCrossThreadMessages(); });
  return box;
}

export async function attachPngImages(names: readonly string[]): Promise<void> {
  const files = names.map((name, idx) => new File([new Uint8Array([137, 80, 78, 71, idx])], name, { type: "image/png" }));
  fireEvent.change(await screen.findByTestId("composer-image-input"), { target: { files } });
}

export async function quotePlainReplySubstring(substring: string): Promise<void> {
  const reply = await screen.findByTestId("block-assistant-b-reply");
  selectSubstring(findTextNode(reply, substring), substring);
  act(() => { document.dispatchEvent(new Event("selectionchange")); });
  fireEvent.mouseUp(reply);
  const quoteBtn = await screen.findByTestId("reply-quote-button");
  fireEvent.pointerDown(quoteBtn);
  fireEvent.mouseDown(quoteBtn);
  fireEvent.pointerUp(quoteBtn);
  fireEvent.mouseUp(quoteBtn);
  fireEvent.click(quoteBtn);
  await screen.findByTestId("composer-quote-strip");
}

function readDomStorageEntries(storage: Storage): readonly string[] {
  const out: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i) ?? "";
    out.push(`${key}=${storage.getItem(key) ?? ""}`);
  }
  return out;
}

export function trackAllDomStorageWrites(): () => readonly string[] {
  const writes: string[] = [];
  const origSetItem: unknown = Object.getOwnPropertyDescriptor(Storage.prototype, "setItem")?.value;
  const spy = vi.spyOn(Storage.prototype, "setItem");
  spy.mockImplementation(function recordSetItem(this: Storage, key: string, value: string): void {
    writes.push(`${key}=${value}`);
    if (typeof origSetItem === "function") Reflect.apply(origSetItem, this, [key, value]);
  });
  onTestFinished(() => { spy.mockRestore(); });
  return () => [...writes];
}

async function dumpAllFourStorages(
  scene: Pick<ConnectedBoardScene, "caches" | "indexedDb">,
  recordedWrites: readonly string[],
): Promise<string> {
  const cacheEntries = await dumpCacheEntries(scene.caches);
  const decodedCacheUrls = cacheEntries.map((entry) => decodeURIComponent(entry.url));
  return JSON.stringify({
    localStorage: readDomStorageEntries(globalThis.localStorage),
    sessionStorage: readDomStorageEntries(globalThis.sessionStorage),
    historicalDomWrites: recordedWrites,
    indexedDb: scene.indexedDb.dump(),
    cacheStorage: cacheEntries,
    decodedCacheUrls,
  });
}

export async function expectAllFourStoragesFreeOf(
  scene: Pick<ConnectedBoardScene, "caches" | "indexedDb">,
  recordedWrites: readonly string[],
  markers: readonly string[],
  stage: string,
): Promise<void> {
  const dump = await dumpAllFourStorages(scene, recordedWrites);
  for (const marker of markers) {
    expect(dump, `${stage}: raw marker "${marker}" must not appear in any storage`).not.toContain(marker);
    expect(dump, `${stage}: URI-encoded marker "${marker}" must not appear in any storage`).not.toContain(
      encodeURIComponent(marker),
    );
  }
}

export function expectDroppedImagesCopyConforms(
  notice: HTMLElement,
  droppedCount: number,
  locale: "zh-CN" | "en",
  forbiddenTokens: readonly string[] = [],
): void {
  const text = notice.textContent.replace(/\s+/gu, " ").trim();
  expect(text.length).toBeGreaterThan(0);
  expect(text).not.toContain("...");
  expect(text).not.toMatch(RAW_I18N_KEY_RE);
  if (locale === "en") {
    expect(text).not.toMatch(CJK_CHAR_RE);
    expect(text).toContain(String(droppedCount));
    expect(text).toMatch(/images?/iu);
    return;
  }
  expect(text).toMatch(CJK_CHAR_RE);
  expect(text).toContain(String(droppedCount));
  expect(text).not.toMatch(MISSING_CJK_ASCII_SPACE_RE);
  for (const token of forbiddenTokens) {
    expect(text).not.toContain(token);
  }
}
