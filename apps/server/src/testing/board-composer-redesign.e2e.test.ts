import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ListAgentSlashCommandsOutput } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { PICKER_COMMANDS, closeBoardWindow, fakeHcSource, freshLoginUrl, startBoardServer, withServerAndBrowser } from "../board-composer-slash-picker-test-fixture.ts";
import { boxesOverlap, settleFrames, type Box } from "../board-composer-test-fixture.ts";
import { openAgentConversation } from "../board-conversation-u5-test-fixture.ts";
import type { RunningServer } from "../index.ts";

// #1015 验收测试（端到端，真后台 + 假 herdr-core + 共用浏览器）：对话输入框改成圆角卡片，上面打字、下面一排按钮（左：粘贴、加附件；右：发送/叫停）。
// - 手机 390×844 开 hasTouch、按钮用 .tap()；电脑 1280×800 用鼠标 .click()。一个干活中的 Claude AI（空框时右边是叫停）。
// - 新按钮只按无障碍角色 + 中英文读屏名称找；沿用的稳定标识只有 message-composer / composer-textarea / composer-image-input /
//   composer-send-button / stop-agent-button / .composer-capsule。
// - 剪贴板是页面里换上的替身（navigator.clipboard）：给文字、给图片、拒绝读取（NotAllowedError）、为空、或没有这个接口；记下 read/readText 调用。
// - 读不到剪贴板的提示：输入框容器里新出现、看得见的 role=status/alert 文字，或含「剪贴板/粘贴/clipboard/paste」的文字。
// - 键盘弹起：把 visualViewport.height 改成 520 再发 resize；安全区：注入 --space-safe-bottom。
// 真机核对项（这里测不了）：iPhone Safari（标签页和「添加到主屏幕」独立窗口）点粘贴时系统「粘贴」确认气泡的弹出、允许、拒绝且不弹两次；
// 独立窗口下卡片底部圆角与底部横条安全区的视觉贴合；选字时系统拷贝菜单不与卡片上方引用条冲突。
const AGENT_ID = "m1:t1", AGENT_NAME = "redesign-1015", AI_LINE = "REDESIGN_1015_AI_READY", KEYBOARD_PX = 520, SAFE_PX = 34;
const SLASH_PATH_RE = /^\/api\/agents\/[^/]+\/slash-commands$/u, SEND_PATH_RE = /^\/api\/agents\/[^/]+\/messages$/u;
const HAN = /\p{Script=Han}/u, PASTE_NAME = /粘贴|paste/iu, SEND_NAME = /发送|send/iu, STOP_NAME = /叫停|停止|stop/iu, REMOVE_IMAGE = /移除图片|remove image/iu;
// 加附件按钮的名字不能带「移除/粘贴/技能」：排除图片条的移除键、粘贴键和旧「+」菜单（「加图片、选技能」）。
const ATTACH_NAME = /^(?!.*(?:移除|删除|remove|delete|粘贴|paste|技能|skill)).*(?:附件|图片|attach|image|file)/iu;
const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const DRAFT = "先看这里：mixed 中英混排，后半句。", CLIP = "**结论。**后文，OK（已确认）";
const LONG_CLIP = "第一段：**结论。**后文。\n第二段：mixed English 与中文混排，全角标点（括号）、引号「」都在。\n第三段：长段落要能自动长高，不能挡住下面的按钮行。\n第四段：完。";

interface Device { readonly label: string; readonly viewport: { readonly width: number; readonly height: number }; readonly touch: boolean; readonly locale: "zh-CN" | "en" }
const PHONE: Device = { label: "手机 390×844 手指", viewport: { width: 390, height: 844 }, touch: true, locale: "zh-CN" }, DESKTOP: Device = { label: "电脑 1280×800 鼠标", viewport: { width: 1280, height: 800 }, touch: false, locale: "en" };
const DEVICES: readonly Device[] = [PHONE, DESKTOP];

interface Board { readonly page: Page; readonly device: Device; readonly sent: () => readonly SentBody[]; readonly appendAiReply: (text: string) => void }
interface Markable { readonly setAttribute: (name: string, value: string) => void } interface ActiveLike { readonly ownerDocument: { readonly activeElement: unknown } }
interface FieldLike { readonly value: string; readonly selectionStart: number | null; readonly selectionEnd: number | null }
const SentSchema = z.object({ text: z.string(), imageIds: z.array(z.string()).optional() }); type SentBody = z.infer<typeof SentSchema>;
const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });
const ButtonGeoSchema = BoxSchema.extend({ radius: z.number(), bg: z.array(z.number()), hit: z.boolean(), icon: z.boolean(), inCard: z.boolean() }); type ButtonGeo = z.infer<typeof ButtonGeoSchema>;
const CardSchema = z.object({ capsule: BoxSchema.extend({ radius: z.number(), bg: z.array(z.number()) }), textarea: BoxSchema.extend({ fontSize: z.number() }), paste: ButtonGeoSchema, attach: ButtonGeoSchema, right: ButtonGeoSchema, visibleButtons: z.number(), padBottom: z.number(), keyboardOpen: z.boolean(), viewW: z.number(), viewH: z.number(), scrollW: z.number() });
type Card = z.infer<typeof CardSchema>;
const HintsSchema = z.array(z.object({ text: z.string(), bottom: z.number() }));
const FieldSchema = z.object({ value: z.string(), selectionStart: z.number().nullable(), selectionEnd: z.number().nullable() });

const CLIPBOARD_SCRIPT = `(() => {
  const st = { mode: "text", text: "", calls: [] }; Object.defineProperty(window, "__clip1015", { value: st });
  const png = Uint8Array.from(atob("${TINY_PNG_B64}"), (c) => c.charCodeAt(0));
  const deny = () => Promise.reject(new DOMException("Read permission denied.", "NotAllowedError"));
  const item = (type, data) => new ClipboardItem({ [type]: new Blob([data], { type }) });
  const fake = { write: () => Promise.resolve(), writeText: () => Promise.resolve(), addEventListener: () => undefined, removeEventListener: () => undefined,
    read: () => { st.calls.push("read"); return st.mode === "denied" ? deny() : Promise.resolve(st.mode === "empty" ? [] : [st.mode === "image" ? item("image/png", png) : item("text/plain", st.text)]); },
    readText: () => { st.calls.push("readText"); return st.mode === "denied" ? deny() : Promise.resolve(st.mode === "text" ? st.text : ""); } };
  Object.defineProperty(Navigator.prototype, "clipboard", { configurable: true, get: () => (st.mode === "missing" ? undefined : fake) });
})()`;

const CARD_PROBE = `(() => {
  const q = (s) => document.querySelector(s), composer = q('[data-testid="message-composer"]'), cap = q('[data-testid="message-composer"] .composer-capsule'), ta = q('[data-testid="composer-textarea"]');
  if (composer === null || cap === null || ta === null) throw new Error("missing composer card");
  const cv = document.createElement("canvas"); cv.width = 1; cv.height = 1; const g = cv.getContext("2d"), radius = (el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
  const rgba = (c) => { g.clearRect(0, 0, 1, 1); g.fillStyle = "rgba(0, 0, 0, 0)"; g.fillStyle = c; g.fillRect(0, 0, 1, 1); return Array.from(g.getImageData(0, 0, 1, 1).data); };
  const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
  const cardBg = () => { for (let el = cap; el !== null; el = el.parentElement) { const c = rgba(getComputedStyle(el).backgroundColor); if (c[3] > 0) return c; } return [255, 255, 255, 255]; };
  const btn = (name) => { const el = q('[data-e2e-1015="' + name + '"]'), r = rect(el), hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    return { ...r, radius: radius(el), bg: rgba(getComputedStyle(el).backgroundColor), hit: hit !== null && el.contains(hit), icon: el.querySelector("svg, img") !== null, inCard: cap.contains(el) }; };
  const visibleButtons = Array.from(cap.querySelectorAll("button")).filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(b).visibility !== "hidden"; }).length;
  const shell = q(".board-shell"), vv = window.visualViewport;
  return { capsule: { ...rect(cap), radius: radius(cap), bg: cardBg() }, textarea: { ...rect(ta), fontSize: parseFloat(getComputedStyle(ta).fontSize) },
    paste: btn("paste"), attach: btn("attach"), right: btn("right"), visibleButtons, padBottom: parseFloat(getComputedStyle(composer).paddingBottom) || 0,
    keyboardOpen: shell !== null && shell.classList.contains("board-shell--keyboard-open"), viewW: window.innerWidth, viewH: vv ? vv.height : window.innerHeight, scrollW: document.documentElement.scrollWidth };
})()`;

const HINTS_PROBE = `(() => {
  const root = document.querySelector('[data-testid="message-composer"]');
  return root === null ? [] : Array.from(root.querySelectorAll("*")).filter((el) => {
    const text = (el.textContent || "").trim(), role = el.getAttribute("role"), r = el.getBoundingClientRect(), shown = r.width > 4 && r.height > 4 && getComputedStyle(el).visibility !== "hidden";
    return el.closest("button, textarea, [role='listbox']") === null && text !== "" && shown && (role === "status" || role === "alert" || (el.children.length === 0 && /剪贴板|粘贴|clipboard|paste/iu.test(text)));
  }).map((el) => ({ text: (el.textContent || "").trim(), bottom: el.getBoundingClientRect().bottom }));
})()`;

const convFileIn = (rootDir: string): string => join(rootDir, "sess-redesign-1015.jsonl");
const jsonl = (rows: readonly unknown[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const aiRow = (text: string, timestamp: string) => ({ type: "assistant", timestamp, message: { content: [{ type: "text", text }] } });

async function bootBoard(rootDir: string): Promise<RunningServer> {
  const workDir = join(rootDir, "repo-1015"), born = Date.parse("2026-12-20T08:00:00.000Z"), hcBin = join(rootDir, "fake-hc-1015");
  mkdirSync(workDir, { recursive: true });
  const foreground = { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir }, status = { state: "working", app: "claude-code" };
  writeFileSync(hcBin, fakeHcSource([{ address: "t1", name: AGENT_NAME, labels: {}, parent: null, argv: ["claude"], cwd: workDir, state: "live", created_ms: born, status_ms: born + 1_000, title: "", turn: 1, reported: true, pid: process.pid, status, foreground }]), "utf8");
  writeFileSync(convFileIn(rootDir), jsonl([{ type: "user", timestamp: "2026-12-20T08:00:01.000Z", message: { content: "REDESIGN_1015_OWNER_TURN" } }, aiRow(AI_LINE, "2026-12-20T08:00:02.000Z")]), "utf8");
  return startBoardServer(rootDir, { hcBin, convFile: convFileIn(rootDir), sessionId: "sess-redesign-1015", hcSession: "isolated-composer-redesign-e2e-1015" });
}

/** 起后台，按设备开一个窗口（剪贴板替身、技能清单、记下发出的话），打开 AI 的对话交给 run；全程不许有未捕获的页面错误。 */
async function withBoard(device: Device, run: (board: Board) => Promise<void>): Promise<void> {
  await withServerAndBrowser("orca-board-1015-", bootBoard, async (server, browser, rootDir) => {
    const context = await browser.newContext({ viewport: { ...device.viewport }, locale: device.locale, hasTouch: device.touch, deviceScaleFactor: 1 });
    const sent: SentBody[] = [], errors: string[] = [];
    try {
      await context.addInitScript(CLIPBOARD_SCRIPT);
      const slashBody: ListAgentSlashCommandsOutput = { supported: true, commands: [...PICKER_COMMANDS], fetchedAt: "2026-12-20T08:00:00.000Z" };
      await context.route((url) => SLASH_PATH_RE.test(decodeURIComponent(url.pathname)), (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(slashBody) }));
      context.on("request", (req) => { if (req.method() === "POST" && SEND_PATH_RE.test(decodeURIComponent(new URL(req.url()).pathname))) sent.push(SentSchema.parse(req.postDataJSON())); });
      const page = await context.newPage();
      page.setDefaultTimeout(5_000); page.on("pageerror", (err) => { errors.push(err.message); });
      await page.goto(await freshLoginUrl(server));
      await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
      await openAgentConversation(page, AGENT_ID); await page.getByText(AI_LINE).waitFor({ state: "visible" });
      const appendAiReply = (text: string): void => { appendFileSync(convFileIn(rootDir), jsonl([aiRow(text, "2026-12-20T08:01:00.000Z")]), "utf8"); };
      await run({ page, device, sent: () => [...sent], appendAiReply });
      expect(errors, `${device.label}：全程没有未捕获的页面错误`).toEqual([]);
    } finally { await closeBoardWindow({ context }); }
  });
}

const capsuleOf = (page: Page): Locator => page.getByTestId("message-composer").locator(".composer-capsule");
// 只认原生 <button>：Chromium 把 <input type="file"> 也算作 button 角色，放在卡片里时会和加附件撞名。
const pasteButton = (page: Page): Locator => capsuleOf(page).getByRole("button", { name: PASTE_NAME }).and(page.locator("button"));
const attachButton = (page: Page): Locator => capsuleOf(page).getByRole("button", { name: ATTACH_NAME }).and(page.locator("button"));
const rightButton = (page: Page): Locator => page.locator('[data-testid="composer-send-button"], [data-testid="stop-agent-button"]');
const textarea = (page: Page): Locator => page.getByTestId("composer-textarea");
const pngFile = (name: string) => ({ name, mimeType: "image/png", buffer: Buffer.from(TINY_PNG_B64, "base64") });
const press = (board: Board, target: Locator): Promise<void> => (board.device.touch ? target.tap() : target.click());

const setClipboard = async (page: Page, mode: "text" | "image" | "denied" | "empty" | "missing", text = ""): Promise<void> => { await page.evaluate(`Object.assign(window.__clip1015, { mode: ${JSON.stringify(mode)}, text: ${JSON.stringify(text)} }); window.__clip1015.calls.length = 0;`); };
const clipboardCalls = async (page: Page): Promise<readonly string[]> => z.array(z.string()).parse(await page.evaluate("window.__clip1015.calls.slice()"));
const readHints = async (page: Page): Promise<z.infer<typeof HintsSchema>> => HintsSchema.parse(await page.evaluate(HINTS_PROBE));
const readField = async (page: Page): Promise<z.infer<typeof FieldSchema>> => FieldSchema.parse(await textarea(page).evaluate((el: FieldLike) => ({ value: el.value, selectionStart: el.selectionStart, selectionEnd: el.selectionEnd })));
const isFocused = async (target: Locator): Promise<boolean> => z.boolean().parse(await target.evaluate((el: ActiveLike) => el.ownerDocument.activeElement === el));

async function readCard(page: Page): Promise<Card> {
  for (const [target, name] of [[pasteButton(page), "paste"], [attachButton(page), "attach"], [rightButton(page), "right"]] as const) await target.evaluate((el: Markable, value: string) => { el.setAttribute("data-e2e-1015", value); }, name);
  await settleFrames(page);
  return CardSchema.parse(await page.evaluate(CARD_PROBE));
}

async function setKeyboardHeight(page: Page, height: number): Promise<void> {
  await page.evaluate(`(() => { const vv = window.visualViewport;
    if (window.__vv1015 === undefined) { window.__vv1015 = { h: window.innerHeight }; Object.defineProperty(vv, "height", { configurable: true, get: () => window.__vv1015.h }); }
    window.__vv1015.h = ${String(height)}; vv.dispatchEvent(new Event("resize")); vv.dispatchEvent(new Event("scroll")); })()`);
  await settleFrames(page);
}

const isBeforeInRow = (card: Card): boolean => card.attach.right <= card.right.left + 0.5 && card.right.top >= card.textarea.bottom - 1;
const centerY = (b: Box): number => (b.top + b.bottom) / 2;
const colorGap = (a: readonly number[], b: readonly number[]): number => Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[1] ?? 0) - (b[1] ?? 0), (a[2] ?? 0) - (b[2] ?? 0));

/** 卡片布局（AC-1、AC-7）：上面打字区、下面一行按钮；左粘贴→加附件，右边圆形按钮；够大、不重叠、不横向溢出。 */
function expectCardLayout(card: Card, label: string): void {
  const { capsule, textarea: ta, paste, attach, right } = card;
  const buttons: readonly (readonly [string, ButtonGeo])[] = [["粘贴", paste], ["加附件", attach], ["右边圆钮", right]];
  expect.soft(capsule.radius, `${label}：卡片是圆角`).toBeGreaterThanOrEqual(8);
  expect.soft(card.visibleButtons, `${label}：卡片里只有三个按钮，不放空按钮`).toBe(3);
  expect.soft(ta.width, `${label}：打字区占满卡片宽`).toBeGreaterThanOrEqual(capsule.width * 0.6);
  for (const [name, b] of buttons) {
    expect.soft(b.inCard && b.icon, `${label}：${name}是卡片里的图标按钮`).toBe(true);
    expect.soft(b.top, `${label}：${name}在打字区下面`).toBeGreaterThanOrEqual(ta.bottom - 1);
    expect.soft(Math.abs(centerY(b) - centerY(paste)), `${label}：${name}和粘贴在同一行`).toBeLessThanOrEqual(4);
    expect.soft(Math.min(b.width, b.height), `${label}：${name}点击区域 ≥36px`).toBeGreaterThanOrEqual(36);
    expect.soft(b.left >= capsule.left - 1 && b.right <= capsule.right + 1 && b.bottom <= capsule.bottom + 1, `${label}：${name}在卡片里`).toBe(true);
    expect.soft(boxesOverlap(b, ta), `${label}：${name}不压打字区`).toBe(false);
  }
  expect.soft(paste.right <= attach.left + 0.5 && attach.right <= right.left + 0.5, `${label}：从左到右是粘贴、加附件……发送`).toBe(true);
  expect.soft(boxesOverlap(paste, attach) || boxesOverlap(attach, right), `${label}：按钮互不重叠`).toBe(false);
  expect.soft(paste.left - capsule.left, `${label}：粘贴靠左`).toBeLessThanOrEqual(24);
  expect.soft(capsule.right - right.right, `${label}：右边圆钮靠右`).toBeLessThanOrEqual(24);
  expect.soft(Math.abs(right.width - right.height) <= 1 && right.radius >= Math.min(right.width, right.height) / 2 - 1, `${label}：右边按钮是圆形`).toBe(true);
  expect.soft(card.scrollW <= card.viewW + 1 && capsule.left >= -0.5 && capsule.right <= card.viewW + 0.5, `${label}：页面无横向溢出`).toBe(true);
}

/** 键盘开着时（AC-7）：三个按钮完整落在 visualViewport 可视区内，且按钮中心点下面就是按钮本身（没被挡住）。 */
function expectButtonsReachable(card: Card, label: string): void {
  for (const [name, b] of [["粘贴", card.paste], ["加附件", card.attach], ["发送/叫停", card.right]] as const) {
    expect.soft(b.top >= -0.5 && b.bottom <= card.viewH + 0.5, `${label}：${name}（${b.top.toFixed(0)}–${b.bottom.toFixed(0)}px）完整在可视区 ${String(card.viewH)}px 内`).toBe(true);
    expect.soft(b.hit, `${label}：${name}没被遮挡、点得到`).toBe(true);
  }
}

it.each(DEVICES)("[AC-1][AC-7] $label：圆角卡片上面打字、下面按钮行（左粘贴+加附件，右圆形醒目发送/叫停），无「+」菜单，按钮 ≥36px 不重叠、无横向溢出、字号够大", (device) => withBoard(device, async (board) => {
    const { page } = board;
    expect(await page.getByTestId("composer-plus-button").count(), "旧「+」按钮拿掉").toBe(0);
    expect(await page.getByTestId("message-composer").locator('[aria-haspopup="menu"]').count(), "输入框里不再有弹菜单的按钮").toBe(0);
    await page.getByTestId("stop-agent-button").waitFor({ state: "visible" });
    expectCardLayout(await readCard(page), `${device.label}（空框，右边叫停）`);
    await press(board, page.getByTestId("stop-agent-button")); await page.getByRole("alertdialog").waitFor({ state: "visible" });
    await press(board, page.getByTestId("stop-cancel-button")); await page.getByRole("alertdialog").waitFor({ state: "hidden" });
    await textarea(page).fill(DRAFT); await page.getByTestId("composer-send-button").waitFor({ state: "visible" });
    const card = await readCard(page);
    expectCardLayout(card, `${device.label}（有字，右边发送）`);
    expect.soft((card.right.bg[3] ?? 0) > 127 && colorGap(card.right.bg, card.capsule.bg) >= 60, `${device.label}：发送是醒目色（与卡片底色明显不同）`).toBe(true);
    expect(card.textarea.fontSize, `${device.label}：输入框字号 ≥16px，iOS 聚焦不放大`).toBeGreaterThanOrEqual(16);
}));

async function pasteAndCheck(board: Board, draft: string, moves: { readonly left: number; readonly select: number }, clip: string): Promise<void> {
  const { page } = board;
  await setClipboard(page, "text", clip); await textarea(page).fill(draft);
  for (let i = 0; i < moves.left; i += 1) await textarea(page).press("ArrowLeft");
  for (let i = 0; i < moves.select; i += 1) await textarea(page).press("Shift+ArrowLeft");
  const [start, end] = [draft.length - moves.left - moves.select, draft.length - moves.left];
  await press(board, pasteButton(page));
  const want = { value: draft.slice(0, start) + clip + draft.slice(end), selectionStart: start + clip.length, selectionEnd: start + clip.length };
  await expect.poll(() => readField(page), { message: `${board.device.label}：贴在光标/选区 [${String(start)}, ${String(end)}) 处，原字不丢，光标落在贴入末尾` }).toEqual(want);
}

it.each(DEVICES)("[AC-2][AC-9] $label：点粘贴把文字插在光标处（中间/开头/末尾）、替换选区，原字不丢；输入框跟着长高；/ 选单照常触发", (device) => withBoard(device, async (board) => {
    const { page } = board;
    await pasteAndCheck(board, DRAFT, { left: 5, select: 0 }, CLIP);
    await pasteAndCheck(board, DRAFT, { left: DRAFT.length, select: 0 }, CLIP);
    await pasteAndCheck(board, DRAFT, { left: 0, select: 0 }, CLIP);
    await pasteAndCheck(board, DRAFT, { left: 3, select: 6 }, CLIP);
    await textarea(page).fill("短"); const before = await readCard(page);
    await pasteAndCheck(board, "短", { left: 0, select: 0 }, LONG_CLIP);
    expect((await readCard(page)).textarea.height, `${device.label}：贴入长段落后输入框长高`).toBeGreaterThan(before.textarea.height + 10);
    await textarea(page).fill("/"); await page.getByRole("listbox").waitFor({ state: "visible" });
    await pasteAndCheck(board, "/", { left: 0, select: 0 }, "gril");
    await expect.poll(() => page.getByRole("listbox").innerText(), { message: `${device.label}：贴完 / 选单还在并筛到 /grilling` }).toContain("/grilling");
}));

it.each(DEVICES)("[AC-3] $label：剪贴板是图片时点粘贴进待发送图片，已打的字不清空，能连图带字发出", (device) => withBoard(device, async (board) => {
    const { page } = board;
    await textarea(page).fill(DRAFT); await setClipboard(page, "image"); await press(board, pasteButton(page));
    await page.getByTestId("message-composer").getByRole("button", { name: REMOVE_IMAGE }).waitFor({ state: "visible" });
    expect(await clipboardCalls(page), "图片经 navigator.clipboard.read() 读出").toContain("read");
    expect((await readField(page)).value, "已打的字不清空").toBe(DRAFT);
    await expect.poll(() => page.getByTestId("composer-send-button").isEnabled(), { message: "图片传完能发" }).toBe(true);
    await press(board, page.getByTestId("composer-send-button"));
    await expect.poll(() => board.sent().map((m) => [m.text, m.imageIds?.length ?? 0]), { message: "连图带字发出" }).toEqual([[DRAFT, 1]]);
}));

it.each(DEVICES)("[AC-4] $label：读取被拒/没有接口/剪贴板为空时框旁给本语言提示，不报错、不丢字和已选图片，被拒不再调 readText；打字或成功粘贴后提示消失", (device) => withBoard(device, async (board) => {
    const { page } = board;
    await page.getByTestId("composer-image-input").setInputFiles(pngFile("kept-1015.png"));
    await page.getByTestId("message-composer").getByRole("button", { name: REMOVE_IMAGE }).waitFor({ state: "visible" });
    const callsByMode = new Map<string, readonly string[]>();
    for (const mode of ["denied", "missing", "empty"] as const) {
      await textarea(page).fill(""); await textarea(page).fill(DRAFT);
      await expect.poll(() => readHints(page), { message: `${mode}：粘贴前（重新打字后）没有提示` }).toEqual([]);
      await setClipboard(page, mode); await press(board, pasteButton(page));
      await expect.poll(async () => (await readHints(page)).length, { message: `${device.label} ${mode}：框旁出现提示` }).toBeGreaterThan(0);
      const hints = (await readHints(page)).map((h) => h.text);
      expect(hints.some((h) => HAN.test(h)), `${mode}：提示语言跟界面（${device.locale}）：${hints.join(" | ")}`).toBe(device.locale === "zh-CN");
      expect((await readField(page)).value, `${mode}：已打的字还在`).toBe(DRAFT);
      expect(await page.getByTestId("message-composer").getByRole("button", { name: REMOVE_IMAGE }).count(), `${mode}：已选图片还在`).toBe(1);
      callsByMode.set(mode, await clipboardCalls(page));
    }
    expect(callsByMode.get("denied"), "read() 被拒（NotAllowedError）后不再调 readText()").toEqual(["read"]);
    await setClipboard(page, "text", CLIP); await press(board, pasteButton(page));
    await expect.poll(() => readHints(page), { message: "成功粘贴后提示消失" }).toEqual([]);
}));

it.each(DEVICES)("[AC-5] $label：点回形针直接打开文件选择器，选的图进待发送，已打的字不动", (device) => withBoard(device, async (board) => {
    const { page } = board;
    await textarea(page).fill(DRAFT);
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), press(board, attachButton(page))]);
    await chooser.setFiles(pngFile("attach-1015.png"));
    await page.getByTestId("message-composer").getByRole("button", { name: /(?:移除图片|remove image) attach-1015\.png/iu }).waitFor({ state: "visible" });
    expect((await readField(page)).value).toBe(DRAFT);
}));

it.each(DEVICES)("[AC-6] $label：按钮行无选技能按钮、打 / 唤出技能列表、占位文字提示 /；回车和点发送都能发，Shift+回车换行，纯空白不能发", (device) => withBoard(device, async (board) => {
    const { page } = board;
    expect(await textarea(page).getAttribute("placeholder"), "占位文字提示能打 /").toContain("/");
    expect(await capsuleOf(page).getByRole("button", { name: /技能|skill/iu }).count(), "按钮行不放选技能").toBe(0);
    await textarea(page).fill("/"); await expect.poll(() => page.getByRole("listbox").innerText(), { message: "/ 唤出技能列表" }).toContain("/grilling");
    await textarea(page).fill("   ");
    expect(await page.getByTestId("composer-send-button").isDisabled(), "纯空白禁用发送").toBe(true);
    await textarea(page).fill("第一条：**结论。**后文"); await textarea(page).press("Enter");
    await expect.poll(() => board.sent().map((m) => m.text), { message: "回车发出" }).toEqual(["第一条：**结论。**后文"]);
    await textarea(page).fill("第一行"); await textarea(page).press("Shift+Enter"); await textarea(page).pressSequentially("第二行");
    expect((await readField(page)).value, "Shift+回车只换行").toBe("第一行\n第二行");
    expect(isBeforeInRow(await readCard(page)), "发送在按钮行右边").toBe(true);
    await press(board, page.getByTestId("composer-send-button"));
    await expect.poll(() => board.sent().map((m) => m.text), { message: "点发送发出" }).toEqual(["第一条：**结论。**后文", "第一行\n第二行"]);
}));

it("[AC-7] 手机：安全区只在外层吃一次；键盘弹起、键盘开着时再多行长高 / AI 追加回复 / 出粘贴失败提示后，三个按钮都在可视区内可点；收起后恢复", () => withBoard(PHONE, async (board) => {
    const { page } = board;
    const setSafe = async (px: number): Promise<void> => { await page.evaluate(`document.documentElement.style.setProperty("--space-safe-bottom", "${String(px)}px")`); };
    await setSafe(0); const flat = await readCard(page);
    await setSafe(SAFE_PX); const safe = await readCard(page);
    expect.soft(flat.capsule.bottom - safe.capsule.bottom, "安全区 34px 只让一次（卡片上移 34px，不是 68px）").toBeCloseTo(SAFE_PX, 0);
    expect.soft(Math.abs(safe.capsule.height - flat.capsule.height), "卡片里面不再叠安全区（卡片高度不变）").toBeLessThanOrEqual(1);
    expect.soft(safe.viewH - safe.capsule.bottom, "卡片底到屏幕底在 [34, 50]px").toBeGreaterThanOrEqual(SAFE_PX - 0.5);
    expect.soft(safe.viewH - safe.capsule.bottom, "卡片底到屏幕底在 [34, 50]px").toBeLessThanOrEqual(SAFE_PX + 16.5);
    await textarea(page).tap(); await setKeyboardHeight(page, KEYBOARD_PX);
    const opened = await readCard(page);
    expect.soft(opened.keyboardOpen && opened.padBottom <= 16, `键盘弹起收掉底部安全区（底边距 ${opened.padBottom.toFixed(1)}px）`).toBe(true);
    expectButtonsReachable(opened, "键盘弹起");
    await textarea(page).pressSequentially("第一行：**结论。**后文");
    for (const line of ["第二行 mixed 中英", "第三行（全角）", "第四行", "第五行"]) { await textarea(page).press("Shift+Enter"); await textarea(page).pressSequentially(line); }
    const grown = await readCard(page);
    expect.soft(grown.textarea.height, "键盘开着时多行输入长高").toBeGreaterThan(opened.textarea.height + 10);
    expectButtonsReachable(grown, "键盘开着时输入框长高后");
    board.appendAiReply("REDESIGN_1015_LATE_REPLY 新回复：**结论。**后文");
    await page.getByText("REDESIGN_1015_LATE_REPLY").first().waitFor({ state: "visible" });
    expectButtonsReachable(await readCard(page), "键盘开着时 AI 追加回复后");
    await setClipboard(page, "denied"); await pasteButton(page).tap();
    await expect.poll(async () => (await readHints(page)).length, { message: "键盘开着时粘贴失败出提示" }).toBeGreaterThan(0);
    expectButtonsReachable(await readCard(page), "键盘开着时出粘贴失败提示后");
    await textarea(page).pressSequentially("再");
    await expect.poll(() => readHints(page), { message: "接着打字提示消失" }).toEqual([]);
    await page.evaluate("document.activeElement instanceof HTMLElement && document.activeElement.blur()"); await setKeyboardHeight(page, PHONE.viewport.height);
    const closed = await readCard(page);
    expect.soft(closed.keyboardOpen, "键盘收起").toBe(false);
    expect.soft(closed.viewH - closed.capsule.bottom, "收起后底部安全区恢复（≥34px）").toBeGreaterThanOrEqual(SAFE_PX - 0.5);
    expect.soft(closed.viewH - closed.capsule.bottom, "收起后底部留白不超过 50px").toBeLessThanOrEqual(SAFE_PX + 16.5);
}));

it.each(DEVICES)("[AC-8][AC-9] $label：粘贴、加附件、叫停、发送都有本语言的 aria-label（读屏名称）", (device) => withBoard(device, async (board) => {
    const { page } = board;
    const zh = device.locale === "zh-CN";
    const labelOf = async (target: Locator, pattern: RegExp, what: string): Promise<void> => {
      const label = ((await target.getAttribute("aria-label")) ?? "").trim();
      expect(label, `${what}要有非空 aria-label`).not.toBe("");
      expect(label, `${what}读屏名称说清用途`).toMatch(pattern);
      expect(HAN.test(label), `${what}读屏名称「${label}」是 ${device.locale} 的`).toBe(zh);
    };
    await labelOf(pasteButton(page), PASTE_NAME, "粘贴按钮"); await labelOf(attachButton(page), ATTACH_NAME, "加附件按钮");
    await labelOf(page.getByTestId("stop-agent-button"), STOP_NAME, "叫停按钮");
    await textarea(page).fill("好"); await labelOf(page.getByTestId("composer-send-button"), SEND_NAME, "发送按钮");
    await expect.poll(() => page.getByRole("button", { name: SEND_NAME }).count(), { message: "发送按钮能按读屏名称找到" }).toBeGreaterThan(0);
}));

it("[AC-8] 电脑：键盘 Tab 走到粘贴按回车贴入、走到加附件按空格打开文件选择、走到发送按回车发出", () => withBoard(DESKTOP, async (board) => {
    const { page } = board;
    const tabTo = async (target: Locator, what: string): Promise<void> => {
      for (let i = 0; i < 8 && !(await isFocused(target)); i += 1) await page.keyboard.press("Tab");
      expect(await isFocused(target), `Tab 能走到${what}`).toBe(true);
    };
    await setClipboard(page, "text", CLIP); await textarea(page).fill(DRAFT);
    await tabTo(pasteButton(page), "粘贴按钮"); await page.keyboard.press("Enter");
    await expect.poll(async () => (await readField(page)).value, { message: "回车触发粘贴" }).toBe(DRAFT + CLIP);
    await tabTo(attachButton(page), "加附件按钮");
    await Promise.all([page.waitForEvent("filechooser"), page.keyboard.press("Space")]);
    await tabTo(page.getByTestId("composer-send-button"), "发送按钮"); await page.keyboard.press("Enter");
    await expect.poll(() => board.sent().map((m) => m.text), { message: "回车发出" }).toEqual([DRAFT + CLIP]);
}));
