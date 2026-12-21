// @vitest-environment happy-dom
// #1015 验收测试（组件级）：对话输入框改成圆角卡片，上面打字、下面一排按钮（左：粘贴、加附件；右：发送/叫停）。
// - 新增的「粘贴」「加附件」按钮只按无障碍角色 + 中英文读屏名称找，不认任何私定的 data-testid；
//   沿用的稳定标识只有 message-composer / composer-textarea / composer-image-input / composer-send-button / stop-agent-button / .composer-capsule。
// - 剪贴板是挂在 navigator.clipboard 上的内存替身：能给文字、给图片、拒绝读取（NotAllowedError）、为空，或干脆没有这个接口。
// - 读不到剪贴板的提示不认私定标识：看输入框容器里新出现的 role=status/alert 文字，或含「剪贴板/粘贴/clipboard/paste」的提示文字。
// - 像素布局、键盘弹起、安全区、字号 ≥16px、触控热区 happy-dom 量不了，见 apps/server/src/testing/board-composer-redesign.e2e.test.ts。
import { AgentSummarySchema, parseJson, type AgentStatus } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import type { ComposerQuote } from "./composer-quote-format.ts";
import { MessageComposer } from "./MessageComposer.tsx";

const HAN = /\p{Script=Han}/u, PASTE_NAME = /粘贴|paste/iu, SEND_NAME = /发送|send/iu, STOP_NAME = /叫停|停止|stop/iu, SKILL_NAME = /技能|skill/iu;
const HINT_TEXT = /剪贴板|粘贴|clipboard|paste/iu, REMOVE_IMAGE = /移除图片|remove image/iu;
// 加附件按钮的名字不能带「移除/粘贴/技能」：排除图片条的移除键、粘贴键和旧「+」菜单（「加图片、选技能」）。
const ATTACH_NAME = /^(?!.*(?:移除|删除|remove|delete|粘贴|paste|技能|skill)).*(?:附件|图片|attach|image|file)/iu;
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
// 照真实内容写：中文不加空格的加粗、全角标点、中英混排。
const DRAFT = "先看这里：mixed 中英混排，后半句。", CLIP = "**结论。**后文，OK（已确认）";

type ClipMode = "text" | "image" | "denied" | "empty" | "missing";
interface FakeClipboard { mode: ClipMode; text: string; readonly calls: string[] }
interface SentMessage { readonly text: string; readonly imageIds: readonly string[] }
interface MountOptions { readonly locale: Locale; readonly status: AgentStatus; readonly quotes: readonly ComposerQuote[]; readonly isDisconnected: boolean; readonly holdSend: boolean }

afterEach(() => { cleanup(); Reflect.deleteProperty(window.navigator, "clipboard"); });

function installClipboard(clip: FakeClipboard): void {
  const denied = (): Promise<never> => Promise.reject(new DOMException("Read permission denied.", "NotAllowedError"));
  const itemOf = (type: string, part: BlobPart) => ({ types: [type], getType: () => Promise.resolve(new Blob([part], { type })) });
  const reads: Readonly<Record<ClipMode, () => Promise<readonly unknown[]>>> = {
    text: () => Promise.resolve([itemOf("text/plain", clip.text)]), image: () => Promise.resolve([itemOf("image/png", PNG_BYTES)]),
    denied, empty: () => Promise.resolve([]), missing: denied,
  };
  const api = {
    read: () => { clip.calls.push("read"); return reads[clip.mode](); }, write: () => Promise.resolve(), writeText: () => Promise.resolve(),
    readText: () => { clip.calls.push("readText"); return clip.mode === "denied" ? denied() : Promise.resolve(clip.mode === "text" ? clip.text : ""); },
  };
  Object.defineProperty(window.navigator, "clipboard", { configurable: true, get: () => (clip.mode === "missing" ? undefined : api) });
}

/** userEvent.setup() 会换掉 navigator.clipboard，所以剪贴板替身要在它之后装。 */
function begin(mode: ClipMode = "text", text = CLIP): { readonly user: UserEvent; readonly clip: FakeClipboard } {
  const user = userEvent.setup(), clip: FakeClipboard = { mode, text, calls: [] };
  installClipboard(clip);
  return { user, clip };
}

const agentIn = (status: AgentStatus) => AgentSummarySchema.parse({
  status, provider: "claude_code", id: "m1:t9", terminalId: "m1:t9", machineCode: "m1", machineLabel: null, name: "redesign-ai", projectId: "repo:2222222222222222",
  parentTerminalId: null, roleLabel: null, groupLabel: null, waitingKind: null, statusSince: "2026-12-20T08:00:00.000Z", activity: null, turnSeq: 3,
});
const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const SLASH_REPLY = { supported: true, fetchedAt: "2026-12-20T08:00:00.000Z", commands: [{ name: "grilling", description: "Grill a plan", argumentHint: null, aliases: [], builtin: false }] };

function mount(initial: Partial<MountOptions> = {}) {
  let opts: MountOptions = { locale: "zh-CN", status: "idle", quotes: [], isDisconnected: false, holdSend: false, ...initial };
  const sent: SentMessage[] = [];
  let releaseSend = (): void => undefined, uploads = 0;
  const sendGate = opts.holdSend ? new Promise<void>((done) => { releaseSend = done; }) : Promise.resolve();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-1015",
    fetch: async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(req.url).pathname), isPost = req.method === "POST";
      if (path.endsWith("/slash-commands")) return reply(SLASH_REPLY);
      if (isPost && path.endsWith("/images")) {
        uploads += 1;
        return reply({ imageId: `img:1015${String(uploads).padStart(8, "0")}`, agentId: "m1:t9", mimeType: "image/png", sizeBytes: 12, expiresAt: "2026-12-20T09:00:00.000Z" });
      }
      if (!isPost || !path.endsWith("/messages")) return new Response("Not Found", { status: 404 });
      const body = parseJson(await req.text(), z.looseObject({ text: z.string(), imageIds: z.array(z.string()).optional() }));
      sent.push({ text: body.text, imageIds: body.imageIds ?? [] });
      await sendGate;
      return reply({ messageId: "msg:redesign1015", agentId: "m1:t9", deliveryState: "queued", sentAt: "2026-12-20T08:00:30.000Z", imageCount: body.imageIds?.length ?? 0 });
    },
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const noop = (): void => undefined;
  const tree = (o: MountOptions) => (
    <QueryClientProvider client={queryClient}>
      <MessageComposer locale={o.locale} apiBundle={apiBundle} agent={agentIn(o.status)} viewingPreviousSession={false} isDisconnected={o.isDisconnected} quotes={o.quotes}
        onRemoveQuote={noop} onQuotesSent={noop} onBackToCurrentSession={noop} onOpenTerminalFallback={noop} onMessageSent={noop} onUnauthorized={noop} onVersionMismatch={noop} />
    </QueryClientProvider>
  );
  const view = render(tree(opts));
  return { sent, releaseSend: () => { releaseSend(); }, rerender: (next: Partial<MountOptions>): void => { opts = { ...opts, ...next }; view.rerender(tree(opts)); } };
}

const composer = (): HTMLElement => screen.getByTestId("message-composer");
const capsule = (): HTMLElement => { const el = composer().querySelector<HTMLElement>(".composer-capsule"); if (el === null) throw new Error("输入框卡片应保留 .composer-capsule"); return el; };
/** 卡片里按读屏名称找唯一的原生 <button>（文件框之类别的「按钮」角色不算）。 */
function cardButton(name: RegExp): HTMLElement {
  const found = within(capsule()).queryAllByRole("button", { name }).filter((el) => el.tagName === "BUTTON");
  if (found.length !== 1 || found[0] === undefined) throw new Error(`卡片里应恰好有一个读屏名称匹配 ${String(name)} 的原生按钮，实际 ${String(found.length)} 个`);
  return found[0];
}
const pasteButton = (): HTMLElement => cardButton(PASTE_NAME);
const attachButton = (): HTMLElement => cardButton(ATTACH_NAME);
const textarea = (): HTMLTextAreaElement => screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
const sendButton = (): HTMLButtonElement => screen.getByTestId<HTMLButtonElement>("composer-send-button");
const imageFile = (name: string): File => new File([PNG_BYTES], name, { type: "image/png" });
const isBefore = (a: Node, b: Node): boolean => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

/** 输入框容器里的提示：role=status/alert 的文字，或不在按钮、输入框、选单里、含剪贴板/粘贴字样的文字。 */
const clipboardHints = (): readonly string[] => Array.from(composer().querySelectorAll<HTMLElement>("*")).filter((el) => {
  const text = el.textContent.trim(), role = el.getAttribute("role");
  return el.closest("button, textarea, [role='listbox']") === null && text !== "" && (role === "status" || role === "alert" || (el.children.length === 0 && HINT_TEXT.test(text)));
}).map((el) => el.textContent.trim());

interface FieldState { readonly value: string; readonly selectionStart: number; readonly selectionEnd: number }

/** AC-2 的判定：结果必须是「光标前 + 剪贴板 + 光标后」（选区被替换），光标落在贴入文本末尾。 */
function expectPastedAtCursor(field: FieldState, draft: string, range: readonly [number, number], clip: string): void {
  expect(field.value, "粘贴应插在光标处（选区被替换），原有前后文字一个不丢").toBe(draft.slice(0, range[0]) + clip + draft.slice(range[1]));
  expect([field.selectionStart, field.selectionEnd], "插入后光标落在刚贴入文本的末尾").toEqual([range[0] + clip.length, range[0] + clip.length]);
}

/** AC-8 的判定：原生 <button>、aria-label 非空、对得上用途，且语言对（中文有汉字、英文没有）。 */
function expectAriaName(button: HTMLElement, pattern: RegExp, locale: Locale, what: string): string {
  const label = (button.getAttribute("aria-label") ?? "").trim();
  expect(button.tagName, `${what}应是原生 <button>`).toBe("BUTTON");
  expect(label, `${what}要有非空 aria-label`).not.toBe("");
  expect(label, `${what}的读屏名称要说清用途`).toMatch(pattern);
  expect(HAN.test(label), `${what}的读屏名称「${label}」应是 ${locale} 的`).toBe(locale === "zh-CN");
  return label;
}

async function setDraftAndSelect(draft: string, range: readonly [number, number]): Promise<void> {
  fireEvent.change(textarea(), { target: { value: draft } });
  await waitFor(() => { expect(textarea().value).toBe(draft); });
  textarea().focus(); textarea().setSelectionRange(range[0], range[1]); fireEvent.select(textarea());
}

async function tabUntil(user: UserEvent, target: () => HTMLElement, what: string): Promise<void> {
  for (let i = 0; i < 8 && document.activeElement !== target(); i += 1) await user.tab();
  expect(document.activeElement, `按 Tab 应能走到${what}`).toBe(target());
}

it("[AC-1] 圆角卡片上面是打字区、下面一排按钮：左边依次粘贴、加附件，右边发送；「+」菜单拿掉，不放选技能按钮和空按钮", () => {
  begin(); mount();
  expect(screen.queryByTestId("composer-plus-button"), "旧「+」按钮应拿掉").toBeNull();
  expect(composer().querySelector('[aria-haspopup="menu"]'), "输入框里不再有弹菜单的按钮").toBeNull();
  const [paste, attach, send, field] = [pasteButton(), attachButton(), sendButton(), textarea()];
  for (const el of [field, send]) expect(capsule().contains(el), "打字区和发送按钮都在同一张卡片里").toBe(true);
  expect(isBefore(field, paste) && isBefore(paste, attach) && isBefore(attach, send), "顺序：打字区 → 粘贴 → 加附件 → 发送").toBe(true);
  const buttons = within(capsule()).getAllByRole("button");
  expect(buttons, "卡片里只有粘贴、加附件、发送三个按钮（语音位只留排版，不放空按钮）").toHaveLength(3);
  for (const b of buttons) {
    expect((b.getAttribute("aria-label") ?? b.textContent).trim(), "不放没有名字的空按钮").not.toBe("");
    expect(b.querySelector("svg, img"), "三个按钮都是图标按钮").not.toBeNull();
  }
  expect(within(composer()).queryAllByRole("button", { name: SKILL_NAME }), "按钮行不单独放选技能").toEqual([]);
});

it("[AC-1] 照决定第 77 条：AI 干活且框空时右边圆钮是叫停（沿用底部确认弹层），有字、图片或引用时换成发送", async () => {
  const { user } = begin(), { rerender } = mount({ status: "working" });
  const stop = screen.getByTestId("stop-agent-button");
  expect(capsule().contains(stop) && screen.queryByTestId("composer-send-button") === null, "空框干活：右边是叫停").toBe(true);
  expect(pasteButton()).toBeTruthy();
  await user.click(stop); await screen.findByRole("alertdialog"); await user.keyboard("{Escape}");
  await waitFor(() => { expect(screen.queryByRole("alertdialog")).toBeNull(); });
  await user.type(textarea(), "好");
  expect(screen.queryByTestId("stop-agent-button"), "有字：叫停换成发送").toBeNull();
  expect(sendButton().disabled).toBe(false);
  await user.clear(textarea()); expect(screen.getByTestId("stop-agent-button")).toBeTruthy();
  rerender({ quotes: [{ text: "引用一句", fromCode: false }] });
  expect(sendButton().disabled, "有引用：发送").toBe(false);
  rerender({ quotes: [] });
  fireEvent.change(screen.getByTestId("composer-image-input"), { target: { files: [imageFile("only-1015.png")] } });
  await waitFor(() => { expect(sendButton().disabled, "只有图片：发送").toBe(false); });
});

it("[AC-2][AC-9] 点粘贴：光标在中间、开头、末尾都插在光标处，有选区时替换选区并保留两侧，光标落在贴入文本末尾", async () => {
  const { user, clip } = begin(); mount();
  const cases: readonly (readonly [number, number])[] = [[5, 5], [0, 0], [DRAFT.length, DRAFT.length], [3, 12]];
  for (const range of cases) {
    clip.calls.length = 0;
    await setDraftAndSelect(DRAFT, range);
    await user.click(pasteButton());
    await waitFor(() => { expectPastedAtCursor(textarea(), DRAFT, range, CLIP); });
    expect(clip.calls.length, "点一下粘贴就去读剪贴板").toBeGreaterThan(0);
  }
});

it("[AC-2] 粘贴不破坏 / 选单：先打 / 唤出技能列表，再贴「gril」，列表还在并筛到 /grilling", async () => {
  const { user, clip } = begin("text", "gril"); mount();
  await user.type(textarea(), "/"); await screen.findByRole("listbox");
  await user.click(pasteButton());
  await waitFor(() => { expectPastedAtCursor(textarea(), "/", [1, 1], "gril"); });
  expect(clip.calls.length, "点一下粘贴就去读剪贴板").toBeGreaterThan(0);
  await waitFor(() => { expect(screen.getByRole("listbox").textContent).toContain("/grilling"); });
});

it("[AC-3] 剪贴板是图片：点粘贴经 navigator.clipboard.read() 进待发送图片，已打的字不清空，能连图带字发出去", async () => {
  const { user, clip } = begin("image"), { sent } = mount();
  await user.type(textarea(), DRAFT); await user.click(pasteButton());
  await waitFor(() => { expect(within(composer()).getAllByRole("button", { name: REMOVE_IMAGE }).length, "图片进了待发送图片条（可移除）").toBe(1); });
  expect(clip.calls, "图片经 read() 读出").toContain("read");
  expect(textarea().value, "已打的字不清空").toBe(DRAFT);
  await waitFor(() => { expect(sendButton().disabled).toBe(false); });
  await user.click(sendButton());
  await waitFor(() => { expect(sent).toEqual([{ text: DRAFT, imageIds: ["img:101500000001"] }]); });
});

it("[AC-4] 读取被拒（NotAllowedError）：不再调 readText、不报错，草稿和已选图片都在，框旁出中文提示，接着打字提示消失", async () => {
  const { user, clip } = begin("denied"); mount({ locale: "zh-CN" });
  fireEvent.change(screen.getByTestId("composer-image-input"), { target: { files: [imageFile("kept-1015.png")] } });
  await screen.findByRole("button", { name: "移除图片 kept-1015.png" });
  await user.type(textarea(), DRAFT);
  expect(clipboardHints(), "粘贴前没有提示").toEqual([]);
  await user.click(pasteButton());
  await waitFor(() => { expect(clipboardHints().length, "读不到剪贴板时框旁有一句提示").toBeGreaterThan(0); });
  expect(clipboardHints().some((h) => HAN.test(h)), `中文界面的提示是中文：${clipboardHints().join(" | ")}`).toBe(true);
  expect(clip.calls, "read() 被拒后不再调 readText()（Safari 免得弹两次确认）").toEqual(["read"]);
  expect(textarea().value, "已打的字还在").toBe(DRAFT);
  expect(screen.getByRole("button", { name: "移除图片 kept-1015.png" }), "已选图片还在").toBeTruthy();
  await user.type(textarea(), "再");
  await waitFor(() => { expect(clipboardHints(), "继续打字后提示消失").toEqual([]); });
});

it("[AC-4] 没有剪贴板接口、剪贴板为空：同样给提示且不丢字；英文提示不夹中文，成功粘贴后提示清掉", async () => {
  const { user, clip } = begin("missing"); mount({ locale: "en" });
  for (const mode of ["missing", "empty"] as const) {
    await user.clear(textarea()); await user.type(textarea(), DRAFT);
    await waitFor(() => { expect(clipboardHints(), `${mode}：粘贴前（或重新打字后）没有提示`).toEqual([]); });
    clip.mode = mode;
    await user.click(pasteButton());
    await waitFor(() => { expect(clipboardHints().length, `${mode}：框旁有提示`).toBeGreaterThan(0); });
    expect(clipboardHints().some((h) => HAN.test(h)), `${mode}：英文界面的提示不夹中文：${clipboardHints().join(" | ")}`).toBe(false);
    expect(textarea().value, `${mode}：已打的字还在`).toBe(DRAFT);
  }
  clip.mode = "text"; textarea().setSelectionRange(DRAFT.length, DRAFT.length); fireEvent.select(textarea());
  await user.click(pasteButton());
  await waitFor(() => { expect(textarea().value).toBe(DRAFT + CLIP); });
  await waitFor(() => { expect(clipboardHints(), "成功粘贴后提示清掉").toEqual([]); });
});

it("[AC-5] 点回形针直接打开文件选择器，选的图进待发送；框外拖图、框内直接粘贴图片照常可用", async () => {
  const { user } = begin(); mount();
  await user.type(textarea(), DRAFT);
  const input = screen.getByTestId<HTMLInputElement>("composer-image-input"), opened = vi.fn();
  input.addEventListener("click", opened);
  await user.click(attachButton());
  expect(opened, "点加附件直接触发文件选择器").toHaveBeenCalledTimes(1);
  fireEvent.change(input, { target: { files: [imageFile("pick-1015.png")] } });
  fireEvent.drop(composer(), { dataTransfer: { items: [], files: [imageFile("drop-1015.png")], types: ["Files"] } });
  fireEvent.paste(textarea(), { clipboardData: { items: [], files: [imageFile("inline-1015.png")], types: ["Files"] } });
  for (const name of ["pick-1015.png", "drop-1015.png", "inline-1015.png"]) await screen.findByRole("button", { name: `移除图片 ${name}` });
  expect(textarea().value, "加图不动已打的字").toBe(DRAFT);
});

it("[AC-5] 断网时、发送中加附件按钮禁用", async () => {
  const { user } = begin(), { rerender, releaseSend, sent } = mount({ holdSend: true });
  expect(attachButton()).toHaveProperty("disabled", false);
  await user.type(textarea(), "发出去"); await user.click(sendButton());
  await waitFor(() => { expect(sent).toHaveLength(1); });
  expect(attachButton(), "发送中禁用").toHaveProperty("disabled", true);
  releaseSend();
  await waitFor(() => { expect(attachButton()).toHaveProperty("disabled", false); });
  rerender({ isDisconnected: true });
  expect(attachButton(), "断网禁用").toHaveProperty("disabled", true);
});

it("[AC-6] 按钮行没有选技能按钮，打 / 照样唤出技能列表；占位文字中英两份都提示能打 /", async () => {
  const { user } = begin(), { rerender } = mount({ locale: "zh-CN" });
  expect(textarea().placeholder, "中文占位文字提示 /").toContain("/");
  expect(within(capsule()).queryAllByRole("button", { name: SKILL_NAME })).toEqual([]);
  await user.type(textarea(), "/");
  await waitFor(() => { expect(screen.getByRole("listbox").textContent).toContain("/grilling"); });
  rerender({ locale: "en" });
  expect(textarea().placeholder, "英文占位文字提示 /").toContain("/");
  expect(HAN.test(textarea().placeholder), "英文占位文字不夹中文").toBe(false);
});

it("[AC-6] 回车发送、Shift+回车换行、点发送也能发，纯空白不能发", async () => {
  const { user } = begin(), { sent } = mount();
  expect(isBefore(attachButton(), sendButton()), "发送键在按钮行右边（加附件之后）").toBe(true);
  await user.type(textarea(), "   ");
  expect(sendButton().disabled, "纯空白禁用发送").toBe(true);
  await user.clear(textarea());
  await user.type(textarea(), "第一条：**结论。**后文{Enter}");
  await waitFor(() => { expect(sent.map((m) => m.text)).toEqual(["第一条：**结论。**后文"]); });
  await waitFor(() => { expect(textarea().value).toBe(""); });
  await user.type(textarea(), "第一行{Shift>}{Enter}{/Shift}第二行");
  expect(textarea().value, "Shift+回车只换行").toBe("第一行\n第二行");
  expect(sent).toHaveLength(1);
  await user.click(sendButton());
  await waitFor(() => { expect(sent.map((m) => m.text)).toEqual(["第一条：**结论。**后文", "第一行\n第二行"]); });
});

it("[AC-8] 粘贴、加附件、发送、叫停都有中英文 aria-label，切换语言无残留", async () => {
  const { user } = begin(), { rerender } = mount({ locale: "en", status: "working" });
  const names = (locale: Locale): readonly string[] => [
    expectAriaName(pasteButton(), PASTE_NAME, locale, "粘贴按钮"), expectAriaName(attachButton(), ATTACH_NAME, locale, "加附件按钮"),
    expectAriaName(screen.getByTestId("stop-agent-button"), STOP_NAME, locale, "叫停按钮"),
  ];
  const enIdle = names("en");
  rerender({ locale: "zh-CN" }); const zhIdle = names("zh-CN");
  await user.type(textarea(), "好");
  const zhSend = expectAriaName(sendButton(), SEND_NAME, "zh-CN", "发送按钮");
  rerender({ locale: "en" }); const enSend = expectAriaName(sendButton(), SEND_NAME, "en", "发送按钮");
  expect(new Set([...enIdle, enSend, ...zhIdle, zhSend]).size, "每个按钮中英名称各不相同").toBe(8);
});

it("[AC-8] 键盘能操作：Tab 到粘贴按回车贴入，Tab 到加附件按空格打开文件选择，Tab 到发送按回车发出", async () => {
  const { user } = begin(), { sent } = mount();
  await user.type(textarea(), DRAFT);
  const opened = vi.fn();
  screen.getByTestId("composer-image-input").addEventListener("click", opened);
  await tabUntil(user, pasteButton, "粘贴按钮"); await user.keyboard("{Enter}");
  await waitFor(() => { expect(textarea().value).toBe(DRAFT + CLIP); });
  await tabUntil(user, attachButton, "加附件按钮"); await user.keyboard(" ");
  expect(opened, "空格键触发文件选择器").toHaveBeenCalledTimes(1);
  await tabUntil(user, sendButton, "发送按钮"); await user.keyboard("{Enter}");
  await waitFor(() => { expect(sent.map((m) => m.text)).toEqual([DRAFT + CLIP]); });
});

it("[AC-9] 埋错自检：粘贴覆盖或无视光标时 AC-2 判定必红；去掉发送按钮 aria-label 时 AC-8 判定必红", () => {
  const overwritten: FieldState = { value: CLIP, selectionStart: CLIP.length, selectionEnd: CLIP.length };
  expect(() => { expectPastedAtCursor(overwritten, DRAFT, [5, 5], CLIP); }, "粘贴覆盖整段已打文字").toThrow();
  const appended: FieldState = { value: DRAFT + CLIP, selectionStart: (DRAFT + CLIP).length, selectionEnd: (DRAFT + CLIP).length };
  expect(() => { expectPastedAtCursor(appended, DRAFT, [5, 5], CLIP); }, "无视光标一律贴到末尾").toThrow();
  begin(); mount();
  fireEvent.change(textarea(), { target: { value: "好" } });
  const send = sendButton();
  expect(expectAriaName(send, SEND_NAME, "zh-CN", "发送按钮")).not.toBe("");
  send.removeAttribute("aria-label");
  expect(() => { expectAriaName(send, SEND_NAME, "zh-CN", "发送按钮"); }, "发送按钮没了读屏名称").toThrow();
});
