import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ConversationSessionIdSchema } from "@orca-board/contract";
import { build as viteBuild } from "vite";
import { startServer, type RunningServer } from "./index.ts";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  expandCollapsedProjects,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";

// #400 browser fixture: one Claude Code AI (`claude-style`, local machine m1) whose conversation file holds every
// kind of block the conversation area draws: two owner messages (long enough to reach the bubble's widest size,
// one with an image), AI replies (one long enough to fill the reading column and to be scrolled under the top
// edge), a thinking block, a Bash tool call with a long command, and one unreadable line. The board is opened in
// a real browser at the given window size, showing that AI's conversation; everything else is read from outside
// by the existing test ids (`conversation-view`, `block-*`, `delivery-badge-*`, `jump-latest-button`, ...).
// No message text contains the role names (the Chinese "you", "You", "AI"), so they can be looked for anywhere.
const BOARD_DIR = resolve(import.meta.dirname, "../../board");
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

function terminalRecord(workDir: string): Record<string, unknown> {
  const created = Date.parse("2026-12-10T07:59:00.000Z");
  return {
    address: "t1", name: AGENT_NAME, labels: {}, parent: null, argv: ["claude"], cwd: workDir, state: "live",
    created_ms: created, status_ms: created + 1_000, title: "", turn: 1, reported: true, pid: process.pid,
    status: { state: "working", app: "claude-code" },
    foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
  };
}

// A fake `hc connect`: newline JSON-RPC until `hello {framed: true}`, then 9-byte frames (u32le channel,
// u8 kind, u32le length). `terminal.attach` shows the screen text; `terminal.send` writes the message into the
// conversation file the way Claude Code would, so the backend sees it delivered and then read.
// `record`, `convFile` and `screen` are defined by the lines written in front of this body.
const FAKE_HC_BODY = `
const methods = ["hello", "events.subscribe", "terminal.list", "machine.list", "terminal.read", "terminal.attach", "terminal.send"];
let framedMode = false;
let inbox = Buffer.alloc(0);
let lastChannel = 0;
const writeFrame = (channel, kind, body) => {
  const head = Buffer.alloc(9);
  head.writeUInt32LE(channel, 0);
  head.writeUInt8(kind, 4);
  head.writeUInt32LE(body.length, 5);
  process.stdout.write(Buffer.concat([head, body]));
};
const answer = (id, payload) => {
  const json = JSON.stringify({ jsonrpc: "2.0", id, ...payload });
  if (framedMode) writeFrame(0, 0, Buffer.from(json, "utf8"));
  else process.stdout.write(json + "\\n");
};
const results = {
  "events.subscribe": () => ({ seq: 1, terminals: [record] }),
  "terminal.list": () => ({ terminals: [record], hidden_finished: 0, machines: [] }),
  "machine.list": () => ({ machines: [] }),
  "terminal.read": () => ({ text: screen.toString("utf8"), complete: true, how: "screen", why: null }),
  "terminal.send": (params) => {
    appendFileSync(convFile, JSON.stringify({ type: "user", message: { content: params.text } }) + "\\n");
    return { started: true, status: "working", turn: 2 };
  },
};
const onRequest = (req) => {
  const params = req.params ?? {};
  if (req.method === "hello") {
    answer(req.id, { result: { framed: params.framed === true, version: "0.1.23", generation: 1, features: ["framed", "attach", "resize_notifications"], methods } });
    framedMode = params.framed === true;
  } else if (req.method === "terminal.attach") {
    lastChannel += 1;
    answer(req.id, { result: { channel: lastChannel, resize_notifications: true, automatic_input: true, terminal: { ...record, cols: 80, rows: 24 } } });
    writeFrame(lastChannel, 0, screen);
  } else if (results[req.method] !== undefined) {
    answer(req.id, { result: results[req.method](params) });
  } else {
    answer(req.id, { error: { code: -32601, message: "unknown method", data: { kind: "unknown_method" } } });
  }
};
process.stdin.on("data", (chunk) => {
  inbox = Buffer.concat([inbox, chunk]);
  while (!framedMode) {
    const end = inbox.indexOf(10);
    if (end < 0) return;
    const line = inbox.subarray(0, end).toString("utf8").trim();
    inbox = inbox.subarray(end + 1);
    if (line !== "") onRequest(JSON.parse(line));
  }
  while (inbox.length >= 9 && inbox.length >= 9 + inbox.readUInt32LE(5)) {
    const channel = inbox.readUInt32LE(0);
    const kind = inbox.readUInt8(4);
    const body = inbox.subarray(9, 9 + inbox.readUInt32LE(5));
    inbox = inbox.subarray(9 + body.length);
    if (channel === 0 && kind === 0) onRequest(JSON.parse(body.toString("utf8")));
    else if (kind === 2) writeFrame(channel, 2, Buffer.alloc(0));
  }
});
`;

function writeFakeHc(rootDir: string, workDir: string, convFile: string): string {
  const bin = join(rootDir, "fake-hc-conversation-style");
  const head = [
    "#!/usr/bin/env node",
    'import { appendFileSync } from "node:fs";',
    `const record = ${JSON.stringify(terminalRecord(workDir))};`,
    `const convFile = ${JSON.stringify(convFile)};`,
    `const screen = Buffer.from(${JSON.stringify(`${SCREEN_TEXT}\r\n`)}, "utf8");`,
  ];
  writeFileSync(bin, `${head.join("\n")}\n${FAKE_HC_BODY}`, { encoding: "utf8", mode: 0o755 });
  chmodSync(bin, 0o755);
  return bin;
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

async function openConversation(browser: Browser, server: RunningServer, size: WindowSize, locale: BoardLocale): Promise<Page> {
  const code = await mintBoardPairingCode(server);
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 1, locale });
  const page = await context.newPage();
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await expandCollapsedProjects(page);
  await page.getByText(AGENT_NAME, { exact: true }).first().click();
  await page.getByTestId("conversation-view").getByText(LAST_REPLY_MARK).waitFor({ state: "visible", timeout: 8_000 });
  await page.mouse.move(0, 0);
  return page;
}

async function startStyleServer(rootDir: string, convFile: string): Promise<RunningServer> {
  const workDir = join(rootDir, "demo-repo");
  mkdirSync(workDir, { recursive: true });
  const outDir = join(rootDir, "board-dist");
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir, emptyOutDir: true } });
  const env = {
    ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: writeFakeHc(rootDir, workDir, convFile),
    HC_SESSION: "isolated-board-conversation-style-e2e-400", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  return bootWithBoardClock((now) => startServer({ boardDistDir: outDir, configOptions: { env }, sessionLocator: locatorFor(convFile), now }));
}

/**
 * Builds the board, starts an isolated backend on the fake herdr-core and a browser, then for each locale opens
 * the board at `size`, opens the AI's conversation (waits for its last reply), parks the mouse at the top-left
 * corner and hands the board over. Everything is removed afterwards.
 */
export async function withConversationBoard(
  options: { readonly size: WindowSize; readonly locales?: readonly BoardLocale[] },
  run: (board: ConversationBoard, locale: BoardLocale) => Promise<void>,
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-conversation-style-400-"));
  const convFile = join(rootDir, `${SESSION_ID}.jsonl`);
  writeFileSync(convFile, `${conversationLines().join("\n")}\n`, "utf8");
  let server: RunningServer | null = null;
  let browser: Browser | null = null;
  try {
    const running = await startStyleServer(rootDir, convFile);
    server = running;
    browser = await chromium.launch({
      executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }), headless: true, args: [...CHROMIUM_LAUNCH_ARGS],
    });
    const appendRecord = (record: ClaudeRecord): void => { appendFileSync(convFile, `${JSON.stringify(record)}\n`, "utf8"); };
    const sendOwnerMessage = async (text: string): Promise<void> => {
      await ownerPost(running, `/api/agents/${encodeURIComponent(AGENT_ID)}/messages`, { expectedStatus: "working", text });
    };
    for (const locale of options.locales ?? ["zh-CN"]) {
      const page = await openConversation(browser, running, options.size, locale);
      await run({ page, appendRecord, sendOwnerMessage }, locale);
      await page.context().close();
    }
  } finally {
    if (browser !== null) await browser.close();
    if (server !== null) await server.stop();
    rmSync(rootDir, { recursive: true, force: true });
  }
}
