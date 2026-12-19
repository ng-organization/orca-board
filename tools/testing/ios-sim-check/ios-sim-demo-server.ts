import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import {
  API_PREFIX,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  type AgentSummary,
  type ConversationBlock,
  type ListAgentsOutput,
} from "@orca-board/contract";
import { isPathInsideDir } from "./ios-sim-env.ts";

const DEMO_OWNER_TOKEN = "demo-ios-owner-token-00000000000000000001";
const DEMO_TOKEN_STORAGE_KEY = "orca-board.owner-token";
const DEMO_PROJECT_ID = "local:m1:0000000000000000";
const DEMO_AGENT_ID = "m1:demo-agent";
const DEMO_TERMINAL_ID = "m1:demo-term";
const DEMO_SESSION_ID = "sess-demo-0001";
const DEMO_TIME = "2026-12-18T12:00:00.000Z";

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
};

const DEMO_ASSISTANT_REPLY = [
  "**结论。**输入框字号保持在 16px 及以上时，iOS Safari 点击后不会触发整页放大；同时把「引用所选文字」操作条固定在输入框上方，可以避免被系统编辑菜单遮挡。",
  "",
  "这一段是用于长按选字检查的较长中文段落，包含全角标点、顿号、引号以及连续排版：当用户在手机端阅读回复内容、展开代码块或拖动选区手柄时，页面需要维持稳定滚动位置，键盘弹起后输入框也不能落到软键盘后面。",
  "",
  "```ts",
  "export function isComposerAboveKeyboard(composerBottom: number, keyboardTop: number): boolean {",
  "  return composerBottom <= keyboardTop + 1;",
  "}",
  "```",
  "",
  "请核对切后台挂起再回到前台后的重连提示：网络恢复后应立即回到已连接状态，不同时出现持续的黄条与红条。",
].join("\n");

const DEMO_AGENT: AgentSummary = {
  id: DEMO_AGENT_ID,
  terminalId: DEMO_TERMINAL_ID,
  machineCode: "m1",
  machineLabel: "演示设备",
  projectId: DEMO_PROJECT_ID,
  name: "演示助手",
  parentTerminalId: null,
  roleLabel: null,
  groupLabel: null,
  provider: "claude_code",
  status: "idle",
  waitingKind: null,
  statusSince: DEMO_TIME,
  activity: null,
  turnSeq: 1,
  conversationSeq: 2,
};

const DEMO_AGENTS_PAYLOAD: ListAgentsOutput = {
  serverTime: DEMO_TIME,
  latestSeq: 1,
  projects: [
    {
      kind: "local",
      id: DEMO_PROJECT_ID,
      machineCode: "m1",
      name: "演示项目",
      agents: [DEMO_AGENT],
    },
  ],
};

const DEMO_BLOCKS: readonly ConversationBlock[] = [
  {
    id: "blk-demo-1",
    sessionId: DEMO_SESSION_ID,
    timestamp: DEMO_TIME,
    kind: "owner_message",
    text: "请用中文总结本次手机端界面核对重点，并附一段示例代码，方便长按选字和引用检查。",
    imageCount: 0,
    truncated: false,
    outputId: null,
    deliveryState: "read",
  },
  {
    id: "blk-demo-2",
    sessionId: DEMO_SESSION_ID,
    timestamp: DEMO_TIME,
    kind: "assistant_reply",
    text: DEMO_ASSISTANT_REPLY,
    isError: false,
    truncated: false,
    outputId: null,
  },
];

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
  });
  res.end(JSON.stringify(body));
}

function sendSseInitial(req: IncomingMessage, res: ServerResponse, eventData?: unknown): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
  });
  if (eventData !== undefined) {
    res.write(`id: 1\ndata: ${JSON.stringify(eventData)}\n\n`);
  } else {
    res.write(": connected\n\n");
  }
  req.on("close", () => {
    res.end();
  });
}

function handleApiRequest(req: IncomingMessage, res: ServerResponse, pathname: string): void {
  const apiPath = pathname.slice(API_PREFIX.length);
  if (apiPath === "/board/settings") {
    sendJson(res, 200, { defaultLocale: "zh-CN" });
    return;
  }
  if (apiPath === "/agents") {
    sendJson(res, 200, DEMO_AGENTS_PAYLOAD);
    return;
  }
  if (apiPath === "/events") {
    sendSseInitial(req, res, {
      kind: "snapshot",
      seq: 1,
      serverTime: DEMO_TIME,
      reason: "initial",
      projects: DEMO_AGENTS_PAYLOAD.projects,
    });
    return;
  }
  if (apiPath === `/agents/${encodeURIComponent(DEMO_AGENT_ID)}/conversation` || apiPath === `/agents/${DEMO_AGENT_ID}/conversation`) {
    sendJson(res, 200, {
      agentId: DEMO_AGENT_ID,
      serverTime: DEMO_TIME,
      conversationSeq: 2,
      hasPreviousSessions: false,
      mode: "conversation",
      sessionId: DEMO_SESSION_ID,
      isCurrentSession: true,
      blocks: DEMO_BLOCKS,
      olderCursor: null,
      hasMoreOlder: false,
    });
    return;
  }
  if (apiPath.endsWith("/conversation/events")) {
    sendSseInitial(req, res);
    return;
  }
  if (apiPath.endsWith("/conversation/sessions")) {
    sendJson(res, 200, { agentId: DEMO_AGENT_ID, serverTime: DEMO_TIME, currentSessionId: DEMO_SESSION_ID, sessions: [] });
    return;
  }
  if (apiPath === "/questions") {
    sendJson(res, 200, { serverTime: DEMO_TIME, totalCount: 0, questions: [], groups: [] });
    return;
  }
  if (apiPath.endsWith("/read") && req.method === "POST") {
    sendJson(res, 200, { agentId: DEMO_AGENT_ID, readUpToTurn: 1, status: "idle", changed: false });
    return;
  }
  sendJson(res, 404, { code: "NOT_FOUND", message: `Demo route not found: ${apiPath}` });
}

function injectDemoTokenIntoHtml(rawHtml: string): string {
  const seedScript = `<script>try{localStorage.setItem(${JSON.stringify(DEMO_TOKEN_STORAGE_KEY)},${JSON.stringify(DEMO_OWNER_TOKEN)});localStorage.setItem("orca-board.locale","zh-CN");Object.defineProperty(navigator,"standalone",{configurable:true,get:function(){return true;}});}catch(e){}</script>`;
  return rawHtml.includes("<head>")
    ? rawHtml.replace("<head>", `<head>${seedScript}`)
    : `${seedScript}${rawHtml}`;
}

function serveStaticFile(boardDistDir: string, pathname: string, res: ServerResponse): void {
  const cleanPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/u, "");
  const candidate = resolve(boardDistDir, normalize(cleanPath));
  const target =
    isPathInsideDir(candidate, resolve(boardDistDir)) &&
    existsSync(candidate) &&
    statSync(candidate).isFile()
      ? candidate
      : join(boardDistDir, "index.html");
  const ext = extname(target).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  if (target.endsWith("index.html")) {
    const html = injectDemoTokenIntoHtml(readFileSync(target, "utf8"));
    res.writeHead(200, { "content-type": contentType, "cache-control": "no-store" });
    res.end(html);
    return;
  }
  res.writeHead(200, { "content-type": contentType });
  res.end(readFileSync(target));
}

export interface DemoServerHandle {
  readonly url: string;
  readonly agentId: string;
  readonly close: () => Promise<void>;
}

export async function startIosDemoServer(boardDistDir: string): Promise<DemoServerHandle> {
  const server = createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    if (parsedUrl.pathname.startsWith(`${API_PREFIX}/`) || parsedUrl.pathname === API_PREFIX) {
      handleApiRequest(req, res, parsedUrl.pathname);
      return;
    }
    serveStaticFile(boardDistDir, parsedUrl.pathname, res);
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("启动演示回环服务失败：未能获取监听端口。");
  }
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    agentId: DEMO_AGENT_ID,
    close: () =>
      new Promise<void>((resolvePromise) => {
        server.closeAllConnections();
        server.close(() => {
          resolvePromise();
        });
      }),
  };
}
