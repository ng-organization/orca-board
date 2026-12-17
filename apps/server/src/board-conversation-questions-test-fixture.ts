import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ConversationSessionIdSchema,
  LOCAL_MACHINE_CODE,
  parseJson,
} from "@orca-board/contract";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { z } from "zod";
import { build as viteBuild } from "vite";
import { startServer, type RunningServer } from "./index.ts";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  expandCollapsedProjects,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";

// #430 browser fixture: one board with five AIs on the local machine (m1), read from outside by test ids.
// - alpha, beta, quiet: Claude Code AIs, each with a short conversation file whose last AI reply carries a mark.
//   They report "working", so once a hook question of theirs is answered the backend does not put a
//   terminal-only question for them in its place.
// - manual: an agy AI blocked on a permission prompt with no hook; the backend lists a terminal-only question
//   for it, with the terminal screen text below.
// - login: a Claude Code AI blocked on login; the backend lists a login question for it.
// Hook questions are registered with a hook token bound to one AI, the way the permission hook does it.
const BOARD_DIR = resolve(import.meta.dirname, "../../board");

export interface FixtureAi {
  readonly agentId: string;
  readonly name: string;
  readonly lastReply: string | null;
}

interface FakeTerminal {
  readonly ai: FixtureAi;
  readonly address: string;
  readonly pid: number;
  readonly program: "claude" | "agy";
  readonly status: Readonly<Record<string, string>>;
}

export const ALPHA: FixtureAi = { agentId: "m1:t1", name: "claude-alpha", lastReply: "ALPHA_LAST_REPLY_430" };
export const BETA: FixtureAi = { agentId: "m1:t2", name: "claude-beta", lastReply: "BETA_LAST_REPLY_430" };
export const QUIET: FixtureAi = { agentId: "m1:t3", name: "claude-quiet", lastReply: "QUIET_LAST_REPLY_430" };
export const MANUAL: FixtureAi = { agentId: "m1:t4", name: "agy-manual", lastReply: null };
export const LOGIN: FixtureAi = { agentId: "m1:t5", name: "claude-login", lastReply: null };

/** Terminal-only question id the backend gives the manual AI; login question id it gives the login AI. */
export const MANUAL_QUESTION_ID = "q:obs_m1_t4";
export const LOGIN_QUESTION_ID = "q:login_m1_t5";
export const MANUAL_SCREEN_MARK = "MANUAL_SCREEN_430";

const TERMINALS: readonly FakeTerminal[] = [
  { ai: ALPHA, address: "t1", pid: 43_001, program: "claude", status: { state: "working", app: "claude-code" } },
  { ai: BETA, address: "t2", pid: 43_002, program: "claude", status: { state: "working", app: "claude-code" } },
  { ai: QUIET, address: "t3", pid: 43_003, program: "claude", status: { state: "working", app: "claude-code" } },
  {
    ai: MANUAL, address: "t4", pid: 43_004, program: "agy",
    status: { state: "blocked", kind: "permission", app: "antigravity", msg: "Approve manual step" },
  },
  {
    ai: LOGIN, address: "t5", pid: 43_005, program: "claude",
    status: { state: "blocked", kind: "auth", app: "claude-code", msg: "Session expired" },
  },
];

function terminalRecords(workDir: string): readonly Record<string, unknown>[] {
  const created = Date.parse("2026-12-10T07:59:00.000Z");
  return TERMINALS.map((term, index) => ({
    address: term.address, name: term.ai.name, labels: {}, parent: null, argv: [term.program], cwd: workDir,
    state: "live", created_ms: created + index * 1_000, status_ms: created + 60_000, title: "", turn: 1,
    reported: true, pid: term.pid, status: term.status,
    foreground: { pid: term.pid, name: term.program, argv: [term.program], cwd: workDir },
  }));
}

function conversationText(ai: FixtureAi, lastReply: string): string {
  const at = (second: number): string => new Date(Date.parse("2026-12-10T08:00:00.000Z") + second * 1_000).toISOString();
  const records = [
    { type: "user", timestamp: at(1), message: { content: `${ai.name}: check why the nightly build stopped, then fix it.` } },
    { type: "assistant", timestamp: at(2), message: { content: [{ type: "text", text: "the nightly log shows a stale cache directory." }] } },
    { type: "assistant", timestamp: at(3), message: { content: [{ type: "text", text: `${lastReply} the fix is ready to run.` }] } },
  ];
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

// A fake `hc`: newline JSON-RPC only. It reports the five terminals and answers every screen read with the
// manual AI's prompt; anything else gets an "unknown method" error right away.
function writeFakeHc(rootDir: string, workDir: string): string {
  const bin = join(rootDir, "fake-hc-conversation-questions");
  const screen = `\u001b[33m${MANUAL_SCREEN_MARK}\u001b[0m Allow agy to edit notes.md?\n> 1. Yes  2. No`;
  const lines = [
    "#!/usr/bin/env node",
    'import { createInterface } from "node:readline";',
    `const terminals = ${JSON.stringify(terminalRecords(workDir))};`,
    `const screen = ${JSON.stringify(screen)};`,
    "const handlers = new Map([",
    "  ['events.subscribe', () => ({ seq: 1, terminals })],",
    "  ['terminal.list', () => ({ terminals, hidden_finished: 0, machines: [] })],",
    "  ['machine.list', () => ({ machines: [] })],",
    "  ['terminal.read', () => ({ text: screen, complete: true, how: 'screen', why: null })],",
    "]);",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    "  if (line.trim() === '') return;",
    "  const req = JSON.parse(line);",
    "  const handler = handlers.get(req.method);",
    "  const body = handler !== undefined",
    "    ? { result: handler() }",
    "    : { error: { code: -32601, message: 'unknown method', data: { kind: 'unknown_method' } } };",
    "  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, ...body })}\\n`);",
    "});",
  ];
  writeFileSync(bin, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o755 });
  chmodSync(bin, 0o755);
  return bin;
}

function writeConversationFiles(rootDir: string): SessionLocatorPort {
  const byPid = new Map<number, { readonly sessionId: string; readonly filePath: string }>();
  for (const term of TERMINALS) {
    if (term.ai.lastReply === null) continue;
    const sessionId = `sess-430-${term.address}`;
    const filePath = join(rootDir, `${sessionId}.jsonl`);
    writeFileSync(filePath, conversationText(term.ai, term.ai.lastReply), "utf8");
    byPid.set(term.pid, { sessionId, filePath });
  }
  return {
    locate: (target) => {
      const found = target.rootPid !== null ? byPid.get(target.rootPid) : undefined;
      if (found === undefined) return Promise.resolve({ kind: "empty" });
      return Promise.resolve({
        kind: "located",
        session: {
          provider: "claude_code", sessionId: ConversationSessionIdSchema.parse(found.sessionId),
          filePath: found.filePath, fullFilePath: null, fileExists: true,
        },
      });
    },
  };
}

/** A hook token bound to one AI, as the permission hook running inside that AI's terminal gets. */
export function issueHookToken(server: RunningServer, ai: FixtureAi): string {
  return server.authService.issueCredential(
    { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: ai.agentId },
    300,
    { origin: "restricted_hook", boundAgentId: ai.agentId },
  ).token;
}

// Sets a page flag the moment the question inbox page is ever put on screen, so a test can tell it never was.
const INBOX_WATCH_SCRIPT = `(() => {
  const mark = () => {
    if (document.querySelector('[data-testid="question-inbox-view"]') !== null) globalThis.__orcaInboxShown430 = true;
  };
  new MutationObserver(mark).observe(document, { childList: true, subtree: true });
})();`;

/** True when the question inbox page was on screen at any moment since the board was opened. */
export async function inboxWasEverShown(page: Page): Promise<boolean> {
  return z.boolean().parse(await page.evaluate("globalThis.__orcaInboxShown430 === true"));
}

/** Clicks the AI's row and waits for its conversation (and its last reply, when it has a conversation). */
export async function openConversation(page: Page, ai: FixtureAi): Promise<Locator> {
  await expandCollapsedProjects(page);
  await page.getByTestId(`agent-open-${ai.agentId}`).filter({ visible: true }).first().click();
  const view = page.getByTestId("conversation-view");
  await view.getByRole("heading", { name: ai.name, exact: true }).waitFor({ state: "visible" });
  if (ai.lastReply !== null) await view.getByText(ai.lastReply).waitFor({ state: "visible" });
  return view;
}


async function startBoardServer(rootDir: string): Promise<RunningServer> {
  const workDir = join(rootDir, "demo-repo");
  mkdirSync(workDir, { recursive: true });
  const outDir = join(rootDir, "board-dist");
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir, emptyOutDir: true } });
  const env = {
    ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: writeFakeHc(rootDir, workDir),
    HC_SESSION: "isolated-board-conversation-questions-e2e-430",
    XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  return bootWithBoardClock((now) => startServer({ boardDistDir: outDir, configOptions: { env }, sessionLocator: writeConversationFiles(rootDir), now }));
}

export type BoardLocale = "zh-CN" | "en";

export interface QuestionsBoard {
  readonly page: Page;
  readonly server: RunningServer;
}

/**
 * Builds the board, starts an isolated backend on the fake herdr-core, opens the board in a real browser
 * (1280x800, the given language) logged in on the project list, then hands it over. `prepare` runs on the
 * backend before the browser opens (to register questions). Everything is removed afterwards.
 */
export async function withQuestionsBoard(
  locale: BoardLocale,
  prepare: (server: RunningServer) => Promise<void>,
  run: (board: QuestionsBoard) => Promise<void>,
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-conversation-questions-430-"));
  let server: RunningServer | null = null;
  let browser: Browser | null = null;
  try {
    const running = await startBoardServer(rootDir);
    server = running;
    await prepare(running);
    browser = await chromium.launch({
      executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }),
      headless: true, args: [...CHROMIUM_LAUNCH_ARGS],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale });
    // A wait that never comes true fails with the element it waited for, inside the test's own time limit.
    context.setDefaultTimeout(8_000);
    await context.addInitScript({ content: INBOX_WATCH_SCRIPT });
    const page = await context.newPage();
    await page.goto(`${running.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(running))}`);
    await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible" });
    await run({ page, server: running });
  } finally {
    if (browser !== null) await browser.close();
    if (server !== null) await server.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

export interface AnswerPost {
  readonly questionId: string;
  readonly body: unknown;
}

/** Records every answer the page sends (`POST /api/questions/<id>/answer`), in order. */
export function recordAnswerPosts(page: Page): readonly AnswerPost[] {
  const posts: AnswerPost[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const match = /^\/api\/questions\/([^/]+)\/answer$/u.exec(decodeURIComponent(new URL(request.url()).pathname));
    const questionId = match?.[1];
    if (questionId === undefined) return;
    posts.push({ questionId, body: parseJson(request.postData() ?? "null", z.unknown()) });
  });
  return posts;
}
