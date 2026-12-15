import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ConversationSessionIdSchema, parseJson } from "@orca-board/contract";
import { build as viteBuild } from "vite";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { bootWithBoardClock } from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #448 fixture: Claude Code conversation files holding slash-command records, written the way Claude Code 2.1.332
// writes them (measured by the lead on 12-10, see #425): a command record
// `<command-message>grilling</command-message>\n<command-name>/grilling</command-name>` (plus
// `\n<command-args>…</command-args>` when the command has arguments), followed right away by an `isMeta` record whose
// text starts with `Base directory for this skill:` and carries the skill's body. Built-in commands like `/clear`
// use the older order (`<command-name>` first, indented, empty `<command-args>`). Everything is fake: the skill path
// lives under `/home/example`, and every text that must never reach the board carries a `_448` marker.
//
// A fake `hc connect` (newline JSON-RPC) lists one live Claude Code terminal per fixture AI. Its `terminal.send`
// writes what Claude Code would write into that AI's conversation file: a command record (and, for a known skill,
// the skill-load record) when the text starts with "/", otherwise a plain owner record.

export type ClaudeRecord = Readonly<Record<string, unknown>>;

export const SKILL_BASE_DIR = "/home/example/.claude/skills";
export const SKILL_BODY_MARK = "SKILL_BODY_448";
/** Skills the fake Claude Code "has installed": sending `/<name>` loads it. */
const INSTALLED_SKILLS = ["grilling"];

const at = (second: number): string => new Date(Date.parse("2026-12-10T08:00:00.000Z") + second * 1_000).toISOString();

export function ownerSays(second: number, content: unknown): ClaudeRecord {
  return { type: "user", timestamp: at(second), message: { role: "user", content } };
}

export function aiSays(second: number, text: string): ClaudeRecord {
  return { type: "assistant", timestamp: at(second), message: { role: "assistant", content: [{ type: "text", text }] } };
}

export function metaRecord(second: number, content: unknown): ClaudeRecord {
  return { type: "user", isMeta: true, timestamp: at(second), message: { role: "user", content } };
}

function commandText(name: string, args: string | undefined): string {
  const head = `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>`;
  return args === undefined ? head : `${head}\n<command-args>${args}</command-args>`;
}

/** A slash command typed by the owner, as Claude Code 2.1.332 records it. */
export function slashCommandRecord(second: number, name: string, args?: string): ClaudeRecord {
  return ownerSays(second, commandText(name, args));
}

/** A built-in command such as `/clear`, in the order Claude Code records those (empty arguments). */
export function builtinCommandRecord(second: number, name: string): ClaudeRecord {
  return ownerSays(second, `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args></command-args>`);
}

function skillLoadText(name: string): string {
  return `Base directory for this skill: ${SKILL_BASE_DIR}/${name}\n\n# ${name}\n\n${SKILL_BODY_MARK} interview the owner one question at a time until the plan holds.`;
}

/** The skill-load record Claude Code writes right after a command that loads a skill. */
export function skillLoadRecord(second: number, name: string): ClaudeRecord {
  return metaRecord(second, [{ type: "text", text: skillLoadText(name) }]);
}

function writeConversation(filePath: string, records: readonly ClaudeRecord[]): void {
  writeFileSync(filePath, records.map((r) => `${JSON.stringify(r)}\n`).join(""), "utf8");
}

export interface FixtureAi {
  /** herdr-core terminal address, e.g. `t1`; the board's agent id is `m1:<address>`. */
  readonly address: string;
  readonly name: string;
  readonly records: readonly ClaudeRecord[];
}

interface PlacedAi extends FixtureAi {
  readonly agentId: string;
  readonly cwd: string;
  readonly convFile: string;
}

function terminalOf(ai: PlacedAi, index: number): Record<string, unknown> {
  const created = Date.parse("2026-12-10T07:59:00.000Z") + index * 1_000;
  // Sending checks the AI's process is alive, so every fake terminal points at this test process.
  const pid = process.pid;
  return {
    address: ai.address, name: ai.name, labels: {}, parent: null, argv: ["claude"], cwd: ai.cwd, state: "live",
    created_ms: created, status_ms: created + 500, title: "", turn: 1, reported: true, pid,
    status: { state: "working", app: "claude-code" },
    foreground: { pid, name: "claude", argv: ["claude"], cwd: ai.cwd },
  };
}

// `terminals`, `convFiles` (address -> file) and `skills` are defined by the lines written in front of this body.
const FAKE_HC_BODY = `
const write = (file, record) => appendFileSync(file, JSON.stringify(record) + "\\n");
const stamp = () => new Date().toISOString();
const sendToConversation = (params) => {
  const file = convFiles[params.terminal];
  if (file === undefined) return { error: { code: -32602, message: "no such terminal", data: { kind: "not_found" } } };
  const text = String(params.text);
  const command = /^\\/(\\S+)(?:\\s+([\\s\\S]*))?$/u.exec(text);
  if (command === null) {
    write(file, { type: "user", timestamp: stamp(), message: { role: "user", content: text } });
  } else {
    const [, name, args] = command;
    const head = "<command-message>" + name + "</command-message>\\n<command-name>/" + name + "</command-name>";
    const content = args === undefined ? head : head + "\\n<command-args>" + args + "</command-args>";
    write(file, { type: "user", timestamp: stamp(), message: { role: "user", content } });
    if (skills[name] !== undefined) {
      write(file, { type: "user", isMeta: true, timestamp: stamp(), message: { role: "user", content: [{ type: "text", text: skills[name] }] } });
    }
  }
  return { result: { started: true, status: "working", turn: 2 } };
};
const answers = {
  hello: () => ({ result: { core: { id: "local-core", name: "local-host" } } }),
  "events.subscribe": () => ({ result: { seq: 1, terminals } }),
  "terminal.list": () => ({ result: { terminals, hidden_finished: 0, machines: [] } }),
  "machine.list": () => ({ result: { machines: [] } }),
  "terminal.read": () => ({ result: { text: "SCREEN_448", complete: true, how: "screen", why: null } }),
  "terminal.send": (params) => sendToConversation(params),
};
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const req = JSON.parse(line);
  const answer = answers[req.method];
  const payload = answer === undefined
    ? { error: { code: -32601, message: "unknown method", data: { kind: "unknown_method" } } }
    : answer(req.params ?? {});
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...payload }) + "\\n");
});
`;

function writeFakeHc(rootDir: string, ais: readonly PlacedAi[]): string {
  const bin = join(rootDir, "fake-hc-slash-command-448");
  const skills = Object.fromEntries(INSTALLED_SKILLS.map((name) => [name, skillLoadText(name)]));
  const head = [
    "#!/usr/bin/env node",
    'import { appendFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    'if (process.argv[2] !== "connect") process.exit(2);',
    `const terminals = ${JSON.stringify(ais.map((ai, i) => terminalOf(ai, i)))};`,
    `const convFiles = ${JSON.stringify(Object.fromEntries(ais.map((ai) => [ai.address, ai.convFile])))};`,
    `const skills = ${JSON.stringify(skills)};`,
  ];
  writeFileSync(bin, `${head.join("\n")}\n${FAKE_HC_BODY}`, { encoding: "utf8", mode: 0o755 });
  chmodSync(bin, 0o755);
  return bin;
}

function locatorFor(ais: readonly PlacedAi[]): SessionLocatorPort {
  return {
    locate: (target) => {
      const ai = ais.find((candidate) => candidate.cwd === target.cwd);
      if (ai === undefined) return Promise.resolve({ kind: "empty" });
      return Promise.resolve({
        kind: "located",
        session: {
          provider: "claude_code", sessionId: ConversationSessionIdSchema.parse(`sess-448-${ai.address}`),
          filePath: ai.convFile, fullFilePath: null, fileExists: true,
        },
      });
    },
  };
}

export interface SlashCommandServer {
  readonly server: RunningServer;
}

/**
 * Writes each AI's conversation file, then starts an isolated backend (ORCA_HOME, HC_SESSION and XDG paths all
 * inside `rootDir`) on the fake herdr-core. With `withBoard`, the board is built and served too.
 */
export async function startSlashCommandServer(
  rootDir: string,
  ais: readonly FixtureAi[],
  options?: { readonly withBoard?: boolean },
): Promise<SlashCommandServer> {
  const placed: PlacedAi[] = ais.map((ai) => {
    const cwd = join(rootDir, "work", ai.address);
    mkdirSync(cwd, { recursive: true });
    const convFile = join(rootDir, `sess-448-${ai.address}.jsonl`);
    writeConversation(convFile, ai.records);
    return { ...ai, agentId: `m1:${ai.address}`, cwd, convFile };
  });
  let boardDistDir: string | undefined;
  if (options?.withBoard === true) {
    boardDistDir = join(rootDir, "board-dist");
    await viteBuild({ root: resolve(import.meta.dirname, "../../board"), plugins: [react()], logLevel: "silent", build: { outDir: boardDistDir, emptyOutDir: true } });
  }
  const env = {
    ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: writeFakeHc(rootDir, placed),
    HC_SESSION: "isolated-slash-command-448", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  const server = await bootWithBoardClock((now) => startServer({
    configOptions: { env }, sessionLocator: locatorFor(placed), now, ...(boardDistDir !== undefined ? { boardDistDir } : {}),
  }));
  return { server };
}

function ownerHeaders(server: RunningServer, json: boolean): Record<string, string> {
  return {
    [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}`,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

async function ownerPost(server: RunningServer, path: string, body?: unknown): Promise<string> {
  const res = await fetch(`${server.baseUrl}${path}`, {
    method: "POST", headers: ownerHeaders(server, body !== undefined), ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`POST ${path} failed with status ${String(res.status)}: ${text}`);
  return text;
}

const ConversationResponseSchema = z.object({ mode: z.string(), blocks: z.array(z.record(z.string(), z.unknown())) });
export type ConversationResponse = z.infer<typeof ConversationResponseSchema>;

/** `GET /api/agents/<id>/conversation` as the owner: the raw body text and its parsed blocks. */
export async function getConversation(server: RunningServer, agentId: string): Promise<{ readonly raw: string; readonly body: ConversationResponse }> {
  const res = await fetch(`${server.baseUrl}/api/agents/${encodeURIComponent(agentId)}/conversation`, { headers: ownerHeaders(server, false) });
  const raw = await res.text();
  if (res.status !== 200) throw new Error(`GET conversation of ${agentId} failed with status ${String(res.status)}: ${raw}`);
  return { raw, body: parseJson(raw, ConversationResponseSchema) };
}

/** Texts of the owner-message blocks, in order. */
export function ownerTexts(body: ConversationResponse): readonly string[] {
  return body.blocks.filter((b) => b["kind"] === "owner_message").map((b) => String(b["text"]));
}

const EventSchema = z.record(z.string(), z.unknown());
const BlocksSchema = z.array(z.record(z.string(), z.unknown()));
type ConversationEvent = z.infer<typeof EventSchema>;

interface DeliveryOutcome {
  /** The `conversation_delivery_updated` event that turned the message read, if one came. */
  readonly readUpdate: ConversationEvent | undefined;
  /** The latest version of the block that event points at, as the events carried it. */
  readonly matchedBlock: ConversationEvent | undefined;
  /** Kinds of every event received so far, for failure messages. */
  readonly kinds: readonly string[];
}

export interface ConversationEvents {
  /** Reads events until the message `messageId` is reported read, or `timeoutMs` passes. */
  readonly waitForRead: (messageId: string, timeoutMs: number) => Promise<DeliveryOutcome>;
  readonly close: () => void;
}

function blocksOf(event: ConversationEvent): readonly ConversationEvent[] {
  const many = BlocksSchema.safeParse(event["blocks"]);
  if (many.success) return many.data;
  const one = EventSchema.safeParse(event["block"]);
  return one.success ? [one.data] : [];
}

/** Opens `GET /api/agents/<id>/conversation/events` as the owner and keeps it open until `close`. */
export async function openConversationEvents(server: RunningServer, agentId: string): Promise<ConversationEvents> {
  const ac = new AbortController();
  const res = await fetch(`${server.baseUrl}/api/agents/${encodeURIComponent(agentId)}/conversation/events`, { headers: ownerHeaders(server, false), signal: ac.signal });
  if (res.status !== 200 || res.body === null) throw new Error(`conversation events of ${agentId} failed with status ${String(res.status)}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events: ConversationEvent[] = [];
  let pending = "";
  const isReadOf = (messageId: string) => (e: ConversationEvent): boolean =>
    e["kind"] === "conversation_delivery_updated" && e["messageId"] === messageId && e["deliveryState"] === "read";
  const outcome = (messageId: string): DeliveryOutcome => {
    const readUpdate = events.find(isReadOf(messageId));
    const matchedId = readUpdate?.["matchedBlockId"];
    const matchedBlock = events.flatMap(blocksOf).filter((b) => matchedId !== undefined && b["id"] === matchedId).at(-1);
    return { readUpdate, matchedBlock, kinds: events.map((e) => String(e["kind"])) };
  };
  const waitForRead = async (messageId: string, timeoutMs: number): Promise<DeliveryOutcome> => {
    const deadline = Date.now() + timeoutMs;
    while (!events.some(isReadOf(messageId)) && Date.now() < deadline) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<null>((done) => { timer = setTimeout(() => { done(null); }, deadline - Date.now()); });
      const chunk = await Promise.race([reader.read(), timeout]);
      clearTimeout(timer);
      if (chunk === null || chunk.done) break;
      if (!(chunk.value instanceof Uint8Array)) continue;
      pending += decoder.decode(chunk.value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("data:")) events.push(parseJson(line.slice(5).trim(), EventSchema));
      }
    }
    return outcome(messageId);
  };
  return { waitForRead, close: () => { ac.abort(); } };
}

/** Sends `text` to the AI through `POST /api/agents/<id>/messages` as the owner; returns the new message id. */
export async function sendOwnerMessage(server: RunningServer, agentId: string, text: string): Promise<string> {
  const sent = await ownerPost(server, `/api/agents/${encodeURIComponent(agentId)}/messages`, { expectedStatus: "working", text });
  return parseJson(sent, z.object({ messageId: z.string() })).messageId;
}
