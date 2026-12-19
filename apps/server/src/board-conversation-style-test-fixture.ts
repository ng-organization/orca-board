import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { z } from "zod";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ConversationSessionIdSchema } from "@orca-board/contract";
import { startServer, type RunningServer } from "./index.ts";
import {
  bootWithBoardClock,
  bootWithDistCleanup,
  expandCollapsedProjects,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withBoardBrowserContext,
} from "./board-browser-test-fixture.ts";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { startFakeHerdrServer, type FakeHerdrServerHandle } from "./testing/fake-herdr-server.ts";

// #400 browser fixture: one Claude Code AI (`claude-style`, local machine m1) whose conversation file holds every
// kind of block the conversation area draws: two owner messages (long enough to reach the bubble's widest size,
// one with an image), AI replies (one long enough to fill the reading column and to be scrolled under the top
// edge), a thinking block, a Bash tool call with a long command, and one unreadable line. The board is opened in
// a real browser at the given window size, showing that AI's conversation; everything else is read from outside
// by the existing test ids (`conversation-view`, `block-*`, `delivery-badge-*`, `jump-latest-button`, ...).
// No message text contains the role names (the Chinese "you", "You", "AI"), so they can be looked for anywhere.
const SESSION_ID = "sess-style-400";
const AGENT_NAME = "claude-style";
const AGENT_ID = "m1:t1";

export const SCREEN_TEXT = "STYLE_400_TERMINAL_SCREEN";
export const LONG_REPLY_MARK = "LONG_REPLY_400";
const LAST_REPLY_MARK = "LAST_REPLY_400";
// Longer than any reading column is wide, so a collapsed tool bar has to cut it to stay on one line.
const BASH_COMMAND =
  "pnpm --filter @demo/build run build:nightly -- --cache-dir /var/cache/demo-build/nightly --lockfile pnpm-lock.yaml --report json --verbose --retry 2"
  + " && node tools/compare-lock.mjs --before /var/cache/demo-build/nightly/lock.before.json --after /var/cache/demo-build/nightly/lock.after.json --fail-on-drift";
const LONG_REPLY = `${LONG_REPLY_MARK} ${"the nightly job read a stale cache directory, so the installed versions no longer matched the lock file and the install step fell back to old packages. ".repeat(16)}`;

export type BoardLocale = "zh-CN" | "en";
export interface WindowSize { readonly width: number; readonly height: number }
export const WIDE: WindowSize = { width: 1440, height: 900 };
export const NARROW: WindowSize = { width: 390, height: 844 };

type ClaudeRecord = Readonly<Record<string, unknown>>;
const SendParamsSchema = z.object({ text: z.string() });

const at = (second: number): string => new Date(Date.parse("2026-12-10T08:00:00.000Z") + second * 1_000).toISOString();
const owner = (second: number, content: unknown): ClaudeRecord => ({ type: "user", timestamp: at(second), message: { content } });
const reply = (second: number, content: unknown): ClaudeRecord => ({ type: "assistant", timestamp: at(second), message: { content } });

/** An AI reply appended later, as the AI writing more while the conversation is open. */
export function aiReplyRecord(text: string): ClaudeRecord {
  return reply(120, [{ type: "text", text }]);
}

function conversationLines(): string[] {
  const before: ClaudeRecord[] = [
    owner(1, "the nightly build failed again; read the log first, then decide how to fix it, and write the cache clean-up order into the notes."),
    reply(2, [{ type: "thinking", thinking: "read the nightly log, then compare the lock file with the cache directory timestamps." }, { type: "text", text: LONG_REPLY }]),
    reply(3, [{ type: "tool_use", id: "toolu_style_bash", name: "Bash", input: { command: BASH_COMMAND } }]),
    owner(4, [{ type: "tool_result", tool_use_id: "toolu_style_bash", content: "BUILD_LOG_LINE_1\nBUILD_LOG_LINE_2" }]),
  ];
  const after: ClaudeRecord[] = [
    reply(6, [{ type: "text", text: "the cache clean-up order is fixed; the nightly build will run again once confirmed." }]),
    owner(7, [
      { type: "text", text: "the screenshot shows the nightly error; check against the log whether the cache was read before the clean-up ran." },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
    ]),
  ];
  for (let step = 1; step <= 8; step += 1) {
    after.push(reply(10 + step, [{ type: "text", text: `step ${String(step)}: check the versions in the lock file, confirm the install step reads the new directory, then note the result in the build log for the morning review.` }]));
  }
  after.push(reply(30, [{ type: "text", text: `${LAST_REPLY_MARK} every step is checked.` }]));
  // One line that is not JSON at all: the board shows it as an unreadable segment.
  return [...before.map((r) => JSON.stringify(r)), "{not json at all", ...after.map((r) => JSON.stringify(r))];
}

function startStyleFakeHerdr(workDir: string, convFile: string): Promise<FakeHerdrServerHandle> {
  const created = Date.parse("2026-12-10T07:59:00.000Z");
  const screen = `${SCREEN_TEXT}\r\n`;
  return startFakeHerdrServer({
    framed: true,
    terminals: [{
      address: "t1",
      name: AGENT_NAME,
      argv: ["claude"],
      cwd: workDir,
      createdMs: created,
      statusMs: created + 1_000,
      turn: 1,
      reported: true,
      pid: process.pid,
      status: { state: "working", app: "claude-code" },
      foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
      screen,
    }],
    initialAttachOutput: () => screen,
    handlers: {
      "terminal.send": (params) => {
        const { text } = SendParamsSchema.parse(params);
        appendFileSync(convFile, `${JSON.stringify({ type: "user", message: { content: text } })}\n`);
        return { started: true, status: "working", turn: 2 };
      },
    },
  });
}

function locatorFor(convFile: string): SessionLocatorPort {
  const located = {
    kind: "located" as const,
    session: { provider: "claude_code" as const, sessionId: ConversationSessionIdSchema.parse(SESSION_ID), filePath: convFile, fullFilePath: null, fileExists: true },
  };
  return { locate: (target) => Promise.resolve(target.rootPid === process.pid ? located : { kind: "empty" }) };
}

async function ownerPost(server: RunningServer, path: string, body?: unknown): Promise<string> {
  const headers: Record<string, string> = { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${server.baseUrl}${path}`, { method: "POST", headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`POST ${path} failed with status ${String(res.status)}: ${text}`);
  return text;
}

export interface ConversationBoard {
  readonly page: Page;
  /** The AI writes one more record into its conversation file. */
  readonly appendRecord: (record: ClaudeRecord) => void;
  /** The owner sends a message to the AI through the board's send endpoint; it shows up delivered, then read. */
  readonly sendOwnerMessage: (text: string) => Promise<void>;
}

async function openConversation(context: BrowserContext, server: RunningServer): Promise<Page> {
  const code = await mintBoardPairingCode(server);
  const page = await context.newPage();
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await expandCollapsedProjects(page);
  await page.getByText(AGENT_NAME, { exact: true }).first().click();
  await page.getByTestId("conversation-view").getByText(LAST_REPLY_MARK).waitFor({ state: "visible", timeout: 8_000 });
  await page.mouse.move(0, 0);
  return page;
}

async function startStyleServer(rootDir: string, hcBin: string, convFile: string): Promise<RunningServer> {
  const env = {
    ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: hcBin,
    HC_SESSION: "isolated-board-conversation-style-e2e-400", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  return bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) =>
    bootWithBoardClock((now) => startServer({ boardDistDir, configOptions: { env }, sessionLocator: locatorFor(convFile), now })));
}

/**
 * Starts an isolated backend on the fake herdr-core, then for each locale opens the board in a fresh context
 * at `size`, opens the AI's conversation (waits for its last reply), parks the mouse at the top-left
 * corner and hands the board over. Everything is removed afterwards.
 */
export async function withConversationBoard(
  options: { readonly size: WindowSize; readonly locales?: readonly BoardLocale[] },
  run: (board: ConversationBoard, locale: BoardLocale) => Promise<void>,
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-conversation-style-400-"));
  const workDir = join(rootDir, "demo-repo");
  mkdirSync(workDir, { recursive: true });
  const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
  writeFileSync(convFile, `${conversationLines().join("\n")}\n`, "utf8");
  let fakeHerdr: FakeHerdrServerHandle | null = null;
  let server: RunningServer | null = null;
  try {
    fakeHerdr = await startStyleFakeHerdr(workDir, convFile);
    const running = await startStyleServer(rootDir, fakeHerdr.hcBin, convFile);
    server = running;
    const appendRecord = (record: ClaudeRecord): void => { appendFileSync(convFile, `${JSON.stringify(record)}\n`, "utf8"); };
    const sendOwnerMessage = async (text: string): Promise<void> => {
      await ownerPost(running, `/api/agents/${encodeURIComponent(AGENT_ID)}/messages`, { expectedStatus: "working", text });
    };
    for (const locale of options.locales ?? ["zh-CN"]) {
      const contextOpts = { viewport: { width: options.size.width, height: options.size.height }, deviceScaleFactor: 1, locale };
      await withBoardBrowserContext(contextOpts, async (context) => {
        const page = await openConversation(context, running);
        await run({ page, appendRecord, sendOwnerMessage }, locale);
      });
    }
  } finally {
    if (server !== null) await server.stop();
    await fakeHerdr?.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}
