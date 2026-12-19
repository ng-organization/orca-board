import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConversationSessionIdSchema } from "@orca-board/contract";
import { afterAll, afterEach } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  startFakeHerdrServer,
  writeDeferredFakeHcRelay,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

export interface Seg3FixturePaths {
  readonly orcaHome: string;
  readonly workDir: string;
  readonly stagedDir: string;
  readonly convFile: string;
  readonly fakeHcBin: string;
  readonly sessionLocator: SessionLocatorPort;
}

type DeferredServerResult =
  | { readonly ok: true; readonly handle: FakeHerdrServerHandle }
  | { readonly ok: false; readonly reason: string };

const SEG3_SCREEN_TEXT = "\u001b[32mPLAIN_TERMINAL_SCREEN_OK\u001b[0m\r\n10%\r100% done\r\nCLEAN_BIDI\r\nSYM: \u23fa\u23bf\u280b\u23fa\u23bf\u280b|\r\nASC: 123456|\r\n";
const PutParamsSchema = z.object({ name: z.string(), data: z.string() });
const SendParamsSchema = z.object({ text: z.string() });

const seg3Servers = new Map<string, Promise<DeferredServerResult>>();

async function closeSeg3Entries(onlyRemovedDirs: boolean): Promise<void> {
  for (const [dir, pending] of [...seg3Servers]) {
    if (onlyRemovedDirs && existsSync(dir)) continue;
    seg3Servers.delete(dir);
    const outcome = await pending;
    if (outcome.ok) await outcome.handle.close();
  }
}

try {
  afterEach(() => closeSeg3Entries(true));
  afterAll(() => closeSeg3Entries(false));
} catch (err: unknown) {
  if (!(err instanceof Error) || !/Suite|hook|runner|collect/iu.test(err.message)) throw err;
}

function buildTerminals(workDir: string): readonly FakeHerdrTerminalSpec[] {
  return [
    {
      address: "t1", name: "claude-live", argv: ["claude"], cwd: workDir,
      createdMs: Date.parse("2026-12-07T10:00:00.000Z"), turn: 1, reported: true, pid: process.pid,
      status: { state: "working", app: "claude-code", msg: "Editing files" },
      statusMs: Date.parse("2026-12-07T10:01:00.000Z"),
      foreground: { pid: process.pid, name: "claude", argv: ["claude"], cwd: workDir },
      screen: SEG3_SCREEN_TEXT,
    },
    {
      address: "t2", name: "agy-wait", argv: ["agy"], cwd: workDir,
      createdMs: Date.parse("2026-12-07T10:00:05.000Z"), turn: 1, reported: true, pid: 200,
      status: { state: "blocked", kind: "permission", app: "antigravity", msg: "Approve deploy" },
      statusMs: Date.parse("2026-12-07T10:00:06.000Z"),
      foreground: { pid: 201, name: "agy", argv: ["agy"], cwd: workDir },
      screen: SEG3_SCREEN_TEXT,
    },
    {
      address: "t3", name: "claude-unreported", argv: ["claude"], cwd: workDir,
      createdMs: Date.parse("2026-12-07T10:00:08.000Z"), title: "Claude Code", turn: 0, reported: false, pid: 210,
      status: null, statusMs: Date.parse("2026-12-07T10:00:08.000Z"),
      foreground: { pid: 211, name: "claude", argv: ["claude"], cwd: workDir },
      screen: SEG3_SCREEN_TEXT,
    },
    {
      address: "t4", name: "dev-shell", argv: ["zsh"], cwd: workDir,
      createdMs: Date.parse("2026-12-07T10:00:10.000Z"), title: "zsh work", turn: 0, reported: false, pid: 220,
      status: null,
      foreground: { pid: 221, name: "/usr/bin/htop", argv: ["htop"], cwd: workDir },
      screen: SEG3_SCREEN_TEXT,
    },
  ];
}

function buildConversationJsonl(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 55; i += 1) {
    lines.push(JSON.stringify({
      type: "assistant",
      timestamp: `2026-12-07T10:00:${String(i % 60).padStart(2, "0")}.000Z`,
      message: { content: [{ type: "text", text: `History message #${String(i)}` }] },
    }));
  }
  lines.push(JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-07T10:01:00.000Z",
    message: {
      content: [
        { type: "thinking", thinking: "Internal reasoning hidden by default" },
        {
          type: "tool_use", id: "toolu_edit_1", name: "Edit",
          input: { file_path: "src/demo.ts", old_string: "const oldVal = 1;\n", new_string: "const newVal = 2;\n" },
        },
      ],
    },
  }));
  const longOutput = `LONG_TOOL_HEADER\n${"x".repeat(17_000)}\nLONG_TOOL_TAIL_MARKER`;
  lines.push(JSON.stringify({
    type: "user",
    timestamp: "2026-12-07T10:01:02.000Z",
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_edit_1", content: longOutput }] },
  }));
  lines.push(JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-07T10:01:05.000Z",
    message: { content: [{ type: "text", text: "Ready for review" }] },
  }));
  return `${lines.join("\n")}\n`;
}

function startSeg3FakeHc(dir: string, workDir: string, stagedDir: string, convFile: string): string {
  const deferred = writeDeferredFakeHcRelay(dir, "fake-hc-board-seg3");
  let sendCount = 0;
  const pending = startFakeHerdrServer({
    framed: true, portFile: deferred.portFile, unrefServer: true,
    terminals: buildTerminals(workDir),
    initialAttachOutput: () => SEG3_SCREEN_TEXT,
    handlers: {
      "terminal.put": (raw) => {
        const parsed = PutParamsSchema.parse(raw);
        const filePath = join(stagedDir, parsed.name);
        const bytes = Buffer.from(parsed.data, "base64");
        writeFileSync(filePath, bytes);
        return { path: filePath, bytes: bytes.length };
      },
      "terminal.send": (raw) => {
        const parsed = SendParamsSchema.parse(raw);
        sendCount += 1;
        if (sendCount === 1) {
          appendFileSync(convFile, `${JSON.stringify({ type: "user", message: { content: parsed.text } })}\n`);
          return { started: true, status: "working", turn: 2 };
        }
        return { started: false, status: "working", turn: 2 };
      },
      "terminal.interrupt": () => ({ outcome: "stopped", key: "ctrl-c" }),
    },
  }).then(
    (handle): DeferredServerResult => ({ ok: true, handle }),
    (err: unknown): DeferredServerResult => {
      const reason = err instanceof Error ? err.message : String(err);
      process.stderr.write(`fake seg3 herdr-core failed to start: ${reason}\n`);
      return { ok: false, reason };
    },
  );
  seg3Servers.set(dir, pending);
  return deferred.bin;
}

export function createSeg3E2eFixture(rootDir: string): Seg3FixturePaths {
  const orcaHome = join(rootDir, "orca-home");
  const workDir = join(rootDir, "demo-repo");
  const stagedDir = join(rootDir, "staged");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(stagedDir, { recursive: true });
  const convFile = join(rootDir, "sess-seg3-1.jsonl");
  writeFileSync(convFile, buildConversationJsonl(), "utf8");
  const fakeHcBin = startSeg3FakeHc(rootDir, workDir, stagedDir, convFile);
  const sessionLocator: SessionLocatorPort = {
    locate: (target) => Promise.resolve(target.rootPid === process.pid
      ? {
        kind: "located",
        session: {
          provider: "claude_code", sessionId: ConversationSessionIdSchema.parse("sess-seg3-1"),
          filePath: convFile, fullFilePath: null, fileExists: true,
        },
      }
      : { kind: "empty" }),
  };
  return { orcaHome, workDir, stagedDir, convFile, fakeHcBin, sessionLocator };
}
