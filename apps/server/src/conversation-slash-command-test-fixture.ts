import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, ConversationSessionIdSchema, parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  bootWithBoardClock,
  bootWithDistCleanup,
  resolvePrebuiltBoardDist,
} from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";
import {
  attachFakeHerdrCleanup,
  startFakeHerdrServer,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

// #448 fixture: Claude Code conversation files holding slash-command records, written the way Claude Code 2.1.332
// writes them (measured by the lead on 12-10, see #425): a command record
// `<command-message>grilling</command-message>\n<command-name>/grilling</command-name>` (plus
// `\n<command-args>…</command-args>` when the command has arguments), followed right away by an `isMeta` record whose
// text starts with `Base directory for this skill:` and carries the skill's body. Built-in commands like `/clear`
// use the older order (`<command-name>` first, indented, empty `<command-args>`). Everything is fake: the skill path
// lives under `/home/example`, and every text that must never reach the board carries a `_448` marker.

export type ClaudeRecord = Readonly<Record<string, unknown>>;

export const SKILL_BASE_DIR = "/home/example/.claude/skills";
export const SKILL_BODY_MARK = "SKILL_BODY_448";
/** Skills the fake Claude Code "has installed": sending `/<name>` loads it. */
const INSTALLED_SKILLS = ["grilling"];
const SendParamsSchema = z.object({ terminal: z.string(), text: z.string() });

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

function toPlacedTerminalSpec(ai: PlacedAi, index: number): FakeHerdrTerminalSpec {
  const created = Date.parse("2026-12-10T07:59:00.000Z") + index * 1_000;
  // Sending checks the AI's process is alive, so every fake terminal points at this test process.
  const pid = process.pid;
  return {
    address: ai.address,
    name: ai.name,
    argv: ["claude"],
    cwd: ai.cwd,
    createdMs: created,
    statusMs: created + 500,
    turn: 1,
    reported: true,
    pid,
    status: { state: "working", app: "claude-code" },
    foreground: { pid, name: "claude", argv: ["claude"], cwd: ai.cwd },
    screen: "SCREEN_448",
  };
}

function sendSlashToConversation(
  convFiles: ReadonlyMap<string, string>,
  skills: ReadonlyMap<string, string>,
  rawParams: unknown,
): { readonly started: boolean; readonly status: string; readonly turn: number } {
  const parsed = SendParamsSchema.safeParse(rawParams);
  const file = parsed.success ? convFiles.get(parsed.data.terminal) : undefined;
  if (!parsed.success || file === undefined) {
    throw Object.assign(new Error("no such terminal"), { code: -32602, data: { kind: "not_found" } });
  }
  const append = (record: ClaudeRecord): void => {
    appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
  };
  const stamp = new Date().toISOString();
  const cmdMatch = /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(parsed.data.text);
  if (cmdMatch === null) {
    append({ type: "user", timestamp: stamp, message: { role: "user", content: parsed.data.text } });
  } else {
    const [, name = "", args] = cmdMatch;
    append({ type: "user", timestamp: stamp, message: { role: "user", content: commandText(name, args) } });
    const skillBody = skills.get(name);
    if (skillBody !== undefined) {
      append({ type: "user", isMeta: true, timestamp: stamp, message: { role: "user", content: [{ type: "text", text: skillBody }] } });
    }
  }
  return { started: true, status: "working", turn: 2 };
}

function startSlashFakeHerdr(ais: readonly PlacedAi[]): Promise<FakeHerdrServerHandle> {
  const convFiles = new Map(ais.map((ai) => [ai.address, ai.convFile] as const));
  const skills = new Map(INSTALLED_SKILLS.map((name) => [name, skillLoadText(name)] as const));
  return startFakeHerdrServer({
    coreInfo: { id: "local-core", name: "local-host" },
    terminals: ais.map((ai, i) => toPlacedTerminalSpec(ai, i)),
    handlers: {
      "terminal.send": (raw) => sendSlashToConversation(convFiles, skills, raw),
    },
  });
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
  const fakeHerdr = await startSlashFakeHerdr(placed);
  const env = {
    ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0", ORCA_HC_BIN: fakeHerdr.hcBin,
    HC_SESSION: "isolated-slash-command-448", XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"), XDG_DATA_HOME: join(rootDir, "xdg-data"),
  };
  try {
    const server = options?.withBoard === true
      ? await bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) =>
        bootWithBoardClock((now) => startServer({ configOptions: { env }, sessionLocator: locatorFor(placed), now, boardDistDir })))
      : await bootWithBoardClock((now) => startServer({ configOptions: { env }, sessionLocator: locatorFor(placed), now }));
    return { server: attachFakeHerdrCleanup(server, fakeHerdr) };
  } catch (err: unknown) {
    await fakeHerdr.close();
    throw err;
  }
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
