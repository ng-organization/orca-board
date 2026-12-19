import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ListAgentFilesOutput, ListAgentSlashCommandsOutput, SlashCommand } from "@orca-board/contract";
import type { BrowserContext, Page, Route } from "playwright-core";
import { expect } from "vitest";
import { z } from "zod";
import { expandCollapsedProjects } from "./board-browser-test-fixture.ts";
import { PICKER_COMMANDS, closeBoardWindow, fakeHcSource, freshLoginUrl, startBoardServer, withServerAndBrowser } from "./board-composer-slash-picker-test-fixture.ts";
import { COMPOSER_BROWSER_HELPERS, settleFrames } from "./board-composer-test-fixture.ts";
import type { RunningServer } from "./index.ts";

interface U19Viewport {
  readonly width: number;
  readonly height: number;
}

export const U19_MOBILE: U19Viewport = { width: 390, height: 844 };
export const U19_DESKTOP: U19Viewport = { width: 1280, height: 800 };
export const U19_PROJECT_NAME = "u19-demo-repo";
export const U19_SAFE_TOP_PX = 59;
export const U19_SAFE_BOTTOM_PX = 34;
export const U19_KEYBOARD_HEIGHT = 520;
export const U19_AI_PARAGRAPH =
  "On mobile without a pinned conversation, open the conversation list full screen directly so there is no extra tap; on desktop the left sidebar stays open while the right side shows a centered prompt without duplicating the list.";
export const U19_AI_CODE_LINES: readonly string[] = [
  "export function trimQuote(raw: string): string {",
  '  const line = raw.split("\\n")[0]?.trim() ?? "";',
  '  return line.length > 20 ? `${line.slice(0, 20)}...` : line;',
  "}",
];
export const U19_HIST_QUOTE_FIRST_LINE = "Keep no conversation selected when nothing is pinned so we never pick randomly.";
export const U19_HIST_OWNER_BODY = "Confirmed historical quoted reply body.";

const AGENT_ID = "m1:t1";
const AGENT_NAME = "u19-claude";
const SESSION_ID = "sess-u19-655";
const FETCHED_AT = "2026-12-17T09:00:00.000Z";
const SLASH_PATH_RE = /^\/api\/agents\/[^/]+\/slash-commands$/u;
const FILES_PATH_RE = /^\/api\/agents\/[^/]+\/files$/u;
const SEND_PATH_RE = /^\/api\/agents\/[^/]+\/messages$/u;

const U19_REPO_FILES: readonly string[] = [
  "README.md",
  "apps/board/src/conversation/picker/ComposerLockBanner.tsx",
  "apps/board/src/conversation/picker/ComposerInputBar.tsx",
  "apps/board/src/conversation/picker/MessageComposer.tsx",
  "packages/deep/nested/folder/extremely-long-file-name-for-mobile-check.tsx",
];

const GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "orca-test",
  GIT_COMMITTER_NAME: "orca-test",
  GIT_AUTHOR_EMAIL: "",
  GIT_COMMITTER_EMAIL: "",
};

const SendBodySchema = z.object({ text: z.string() });
const BoxSchema = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number(), width: z.number(), height: z.number() });

const PickerPanelGeoSchema = z.object({
  panel: BoxSchema,
  listbox: BoxSchema,
  textarea: BoxSchema,
  panelText: z.string(),
  overscrollBehavior: z.string(),
  overscrollBehaviorY: z.string(),
});
type U19PickerPanelGeo = z.infer<typeof PickerPanelGeoSchema>;

const SafeMetricsSchema = z.object({
  innerHeight: z.number(),
  scrollHeight: z.number(),
  scrollWidth: z.number(),
  clientWidth: z.number(),
  scrollY: z.number(),
  headerTop: z.number(),
  viewportMeta: z.string(),
});

interface U19SlashCall { readonly refresh: boolean }

interface U19FilesCall { readonly query: string; readonly refresh: boolean }

export type U19FilesAnswer = "pass" | { readonly files: readonly string[] };

interface U19BoardOptions {
  readonly viewport?: U19Viewport;
  readonly locale?: "zh-CN" | "en";
  /** 触屏手机上下文（hasTouch + isMobile），此时 `(pointer: coarse)` 为真。 */
  readonly touch?: boolean;
  /** 追加在默认对话末尾的几条 AI 回复正文，用来撑满一屏。 */
  readonly extraAssistantTexts?: readonly string[];
  readonly slashCommands?: readonly SlashCommand[];
  readonly filesAnswer?: (call: U19FilesCall & { readonly index: number }) => U19FilesAnswer | Promise<U19FilesAnswer>;
}

interface U19Board {
  readonly page: Page;
  readonly slashCalls: () => readonly U19SlashCall[];
  readonly filesCalls: () => readonly U19FilesCall[];
  readonly sentTexts: () => readonly string[];
}

function buildGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  const env: Record<string, string | undefined> = { ...process.env, ...GIT_ENV };
  delete env["GIT_EDITOR"];
  delete env["GIT_PAGER"];
  const git = (args: readonly string[]): void => {
    execFileSync("git", args, { cwd: repoDir, env, stdio: ["ignore", "pipe", "pipe"] });
  };
  git(["init", "-q"]);
  for (const rel of U19_REPO_FILES) {
    mkdirSync(dirname(join(repoDir, rel)), { recursive: true });
    writeFileSync(join(repoDir, rel), `${rel}\n`, "utf8");
  }
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "u19 fixture"]);
}

function buildConversationJsonl(extraAssistantTexts: readonly string[]): string {
  const codeReply = [
    "Keep only the first non-empty line in the preview while preserving the full fenced block for AI:",
    "",
    "```typescript",
    ...U19_AI_CODE_LINES,
    "```",
  ].join("\n");
  const histQuoted = `> ${U19_HIST_QUOTE_FIRST_LINE}\n> Second line detail should not expand in the bubble.\n\n${U19_HIST_OWNER_BODY}`;
  const lines = [
    { type: "user", timestamp: "2026-12-17T09:00:01.000Z", message: { content: histQuoted } },
    { type: "assistant", timestamp: "2026-12-17T09:00:02.000Z", message: { content: [{ type: "text", text: U19_AI_PARAGRAPH }] } },
    { type: "assistant", timestamp: "2026-12-17T09:00:03.000Z", message: { content: [{ type: "text", text: codeReply }] } },
    ...extraAssistantTexts.map((text, i) => ({ type: "assistant", timestamp: `2026-12-17T09:00:${String(4 + i).padStart(2, "0")}.000Z`, message: { content: [{ type: "text", text }] } })),
  ];
  return `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
}

async function bootU19Server(rootDir: string, extraAssistantTexts: readonly string[]): Promise<RunningServer> {
  const repoDir = join(rootDir, "work", U19_PROJECT_NAME);
  buildGitRepo(repoDir);
  const bornMs = Date.parse("2026-12-17T08:59:00.000Z");
  const terminals = [
    {
      address: "t1", name: AGENT_NAME, labels: {}, parent: null, argv: ["claude"], cwd: repoDir,
      state: "live", created_ms: bornMs, status_ms: bornMs + 2_000, title: "", turn: 1, reported: true,
      pid: process.pid, status: { state: "done", app: "claude-code" },
      foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: repoDir },
    },
  ];
  const hcBin = join(rootDir, "fake-hc-u19");
  writeFileSync(hcBin, fakeHcSource(terminals), { encoding: "utf8", mode: 0o755 });
  const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
  writeFileSync(convFile, buildConversationJsonl(extraAssistantTexts), "utf8");
  return startBoardServer(rootDir, { hcBin, convFile, sessionId: SESSION_ID, hcSession: "isolated-u19-655-e2e" });
}

function fulfillFilesRoute(route: Route, answer: U19FilesAnswer, repoRoot: string): Promise<void> {
  if (answer === "pass") return route.continue();
  const body: ListAgentFilesOutput = {
    root: repoRoot,
    files: answer.files.map((path) => ({ path })),
    truncated: false,
    indexTruncated: false,
    fetchedAt: FETCHED_AT,
  };
  return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
}

async function setupRoutes(
  context: BrowserContext,
  repoRoot: string,
  options: U19BoardOptions,
  rec: {
    readonly slash: U19SlashCall[];
    readonly files: U19FilesCall[];
    readonly sent: string[];
    readonly lateFailures: string[];
  },
): Promise<void> {
  const commands = options.slashCommands ?? PICKER_COMMANDS;
  const filesAnswer = options.filesAnswer ?? (() => "pass");
  await context.route((url) => SLASH_PATH_RE.test(decodeURIComponent(url.pathname)), (route) => {
    const refresh = new URL(route.request().url()).searchParams.get("refresh") === "true";
    rec.slash.push({ refresh });
    const body: ListAgentSlashCommandsOutput = { supported: true, commands: [...commands], fetchedAt: FETCHED_AT };
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await context.route((url) => FILES_PATH_RE.test(decodeURIComponent(url.pathname)), async (route) => {
    const url = new URL(route.request().url());
    const call: U19FilesCall = { query: url.searchParams.get("query") ?? "", refresh: url.searchParams.get("refresh") === "true" };
    const index = rec.files.push(call) - 1;
    const reply = await filesAnswer({ ...call, index });
    try {
      await fulfillFilesRoute(route, reply, repoRoot);
    } catch (error: unknown) {
      rec.lateFailures.push(String(error));
    }
  });
  context.on("request", (req) => {
    if (req.method() !== "POST" || !SEND_PATH_RE.test(decodeURIComponent(new URL(req.url()).pathname))) return;
    const parsed = SendBodySchema.safeParse(req.postDataJSON());
    rec.sent.push(parsed.success ? parsed.data.text : `<<unreadable:${req.postData() ?? ""}>>`);
  });
}

async function openConversation(page: Page, extraAssistantTexts: readonly string[]): Promise<void> {
  const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
  await list.waitFor({ state: "visible", timeout: 8_000 });
  await expandCollapsedProjects(list);
  await list.getByTestId(`agent-open-${AGENT_ID}`).first().click();
  await page.getByTestId("conversation-view").getByText(AGENT_NAME).first().waitFor({ state: "visible", timeout: 8_000 });
  await page.getByTestId("composer-textarea").waitFor({ state: "visible", timeout: 5_000 });
  const blocks = page.getByTestId("conversation-blocks");
  await blocks.waitFor({ state: "visible", timeout: 8_000 });
  for (const text of [U19_HIST_OWNER_BODY, U19_AI_PARAGRAPH, ...extraAssistantTexts]) {
    await blocks.getByText(text.slice(0, 40)).first().waitFor({ state: "visible", timeout: 5_000 });
  }
  const firstCodeLine = U19_AI_CODE_LINES[0];
  if (firstCodeLine !== undefined) await blocks.locator("pre").getByText(firstCodeLine).first().waitFor({ state: "visible", timeout: 5_000 });
}

export async function withU19Board(
  options: U19BoardOptions,
  run: (board: U19Board) => Promise<void>,
): Promise<void> {
  const extraAssistantTexts = options.extraAssistantTexts ?? [];
  const boot = (rootDir: string): Promise<RunningServer> => bootU19Server(rootDir, extraAssistantTexts);
  await withServerAndBrowser("orca-board-u19-655-", boot, async (server, browser, rootDir) => {
    const repoRoot = join(rootDir, "work", U19_PROJECT_NAME);
    const touch = options.touch === true ? { hasTouch: true, isMobile: true } : {};
    const context = await browser.newContext({ viewport: { ...(options.viewport ?? U19_MOBILE) }, locale: options.locale ?? "zh-CN", ...touch });
    const slash: U19SlashCall[] = [];
    const files: U19FilesCall[] = [];
    const sent: string[] = [];
    const lateFailures: string[] = [];
    const rec = { slash, files, sent, lateFailures };
    await setupRoutes(context, repoRoot, options, rec);
    const page = await context.newPage();
    page.setDefaultTimeout(6_000);
    try {
      await page.goto(await freshLoginUrl(server));
      await openConversation(page, extraAssistantTexts);
      await run({ page, slashCalls: () => [...rec.slash], filesCalls: () => [...rec.files], sentTexts: () => [...rec.sent] });
    } finally {
      await closeBoardWindow({ context });
    }
  });
}

export async function setU19SafeAndViewport(
  page: Page,
  opts: { readonly top?: number; readonly bottom?: number; readonly vvHeight?: number },
): Promise<void> {
  await page.evaluate(`((o) => {
    if (o.top !== undefined) document.documentElement.style.setProperty("--space-safe-top", o.top + "px");
    if (o.bottom !== undefined) document.documentElement.style.setProperty("--space-safe-bottom", o.bottom + "px");
    if (o.vvHeight === undefined) return;
    const vv = window.visualViewport;
    if (!vv) throw new Error("missing visualViewport");
    let st = window.__orcaU19VvState;
    if (!st) {
      st = { height: window.innerHeight, offsetTop: 0 };
      window.__orcaU19VvState = st;
      Object.defineProperty(vv, "height", { configurable: true, get: () => st.height });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => st.offsetTop });
      Object.defineProperty(vv, "pageTop", { configurable: true, get: () => st.offsetTop });
    }
    st.height = o.vvHeight;
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
  })(${JSON.stringify(opts)})`);
  await settleFrames(page);
}

export async function assertU19MobileSafeViewport(page: Page, label: string): Promise<void> {
  await settleFrames(page);
  const m = SafeMetricsSchema.parse(await page.evaluate(`(() => {
    const d = document.documentElement;
    const h = document.querySelector('[data-testid="conversation-view"] header');
    if (!h) throw new Error("missing conversation header");
    const meta = document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "";
    return {
      innerHeight: window.innerHeight, scrollHeight: d.scrollHeight, scrollWidth: d.scrollWidth,
      clientWidth: d.clientWidth, scrollY: window.scrollY, headerTop: h.getBoundingClientRect().top, viewportMeta: meta,
    };
  })()`));
  expect(m.scrollHeight, `${label}: locked viewport scrollHeight <= innerHeight + 1`).toBeLessThanOrEqual(m.innerHeight + 1);
  expect(m.scrollWidth, `${label}: zero horizontal overflow`).toBeLessThanOrEqual(m.clientWidth + 1);
  expect(m.headerTop >= U19_SAFE_TOP_PX - 0.5 && m.headerTop <= U19_SAFE_TOP_PX + 20.5, `${label}: header top ${m.headerTop.toFixed(1)}px within 59-79px`).toBe(true);
  expect(m.viewportMeta, `${label}: viewport must not lock zoom`).not.toMatch(/user-scalable\s*=\s*(?:no|0)|maximum-scale\s*=\s*1(?:\.0+)?(?:\b|,|$)/iu);
}

export async function readU19PickerPanelGeometry(page: Page): Promise<U19PickerPanelGeo> {
  await settleFrames(page);
  return PickerPanelGeoSchema.parse(await page.evaluate(`(() => {${COMPOSER_BROWSER_HELPERS}
    const ta = byTestId("composer-textarea");
    const listbox = Array.from(document.querySelectorAll('[role="listbox"]')).find((el) => el.checkVisibility());
    if (!listbox) throw new Error("no visible listbox");
    let panel = listbox;
    for (let el = listbox; el !== null && el !== document.body && !el.contains(ta); el = el.parentElement) {
      if (isDrawn(el)) panel = el;
    }
    let scroller = listbox;
    for (const cand of [listbox, ...Array.from(panel.querySelectorAll("*"))]) {
      const s = getComputedStyle(cand);
      if (s.overflowY === "auto" || s.overflowY === "scroll") { scroller = cand; break; }
    }
    const cs = getComputedStyle(scroller);
    return {
      panel: box(panel), listbox: box(listbox), textarea: box(ta),
      panelText: (panel.innerText ?? "").replace(/\\s+/g, " ").trim(),
      overscrollBehavior: cs.overscrollBehavior ?? "",
      overscrollBehaviorY: cs.overscrollBehaviorY ?? "",
    };
  })()`));
}
