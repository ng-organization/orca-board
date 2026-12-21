// #1105 验收测试用：在 127.0.0.1 随机端口起一个假 GitHub API，按路由表应答，
// 校验 Bearer 令牌，并把没认出的请求记下来，方便测试失败时看清记账程序实际调了什么。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { createFakeGitHubState, type FakeGitHubState } from "./flaky-ledger.fake-github-state.integration-helper.ts";
import { ROUTES, type RouteResult } from "./flaky-ledger.fake-github-routes.integration-helper.ts";

export interface FakeGitHub {
  readonly baseUrl: string;
  readonly state: FakeGitHubState;
  readonly close: () => Promise<void>;
}

const JsonObjectSchema = z.record(z.string(), z.unknown());

async function readBody(req: IncomingMessage): Promise<Readonly<Record<string, unknown>> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text.length === 0) return {};
  try {
    return parseJson(text, JsonObjectSchema);
  } catch (err: unknown) {
    if (err instanceof SyntaxError || err instanceof z.ZodError) return null;
    throw err;
  }
}

function repoMatches(state: FakeGitHubState, pathname: string): boolean {
  const m = /^\/repos\/(?<owner>[^/]+)\/(?<name>[^/]+)/u.exec(pathname);
  if (m?.groups === undefined) return true;
  const slug = `${decodeURIComponent(m.groups["owner"] ?? "")}/${decodeURIComponent(m.groups["name"] ?? "")}`;
  return slug.toLowerCase() === state.repo.toLowerCase();
}

function isAuthorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  return header === `Bearer ${token}` || header === `token ${token}`;
}

function send(res: ServerResponse, result: RouteResult): void {
  const headers: Record<string, string> = { "x-ratelimit-remaining": "4999", ...result.headers };
  if (result.text !== undefined) {
    res.writeHead(result.status, { ...headers, "content-type": "text/plain; charset=utf-8" });
    res.end(result.text);
    return;
  }
  res.writeHead(result.status, { ...headers, "content-type": "application/json; charset=utf-8" });
  res.end(result.json === undefined ? "" : JSON.stringify(result.json));
}

async function dispatch(state: FakeGitHubState, token: string, req: IncomingMessage): Promise<RouteResult> {
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", state.apiBase);
  const body = await readBody(req);
  const label = `${method} ${url.pathname}${url.search}`;
  for (const candidate of ROUTES) {
    const m = candidate.method === method ? candidate.pattern.exec(url.pathname) : null;
    if (m === null) continue;
    if (candidate.auth && !isAuthorized(req, token)) {
      state.unhandled.push(`401 ${label}`);
      return { status: 401, json: { message: "Bad credentials" } };
    }
    if (body === null) return { status: 400, json: { message: "Problems parsing JSON" } };
    if (!repoMatches(state, url.pathname)) break;
    return candidate.handle({ state, url, params: m.slice(1), body });
  }
  state.unhandled.push(`404 ${label}`);
  return { status: 404, json: { message: "Not Found" } };
}

export async function startFakeGitHub(repo: string, token: string): Promise<FakeGitHub> {
  const state = createFakeGitHubState(repo);
  const server: Server = createServer((req, res) => {
    dispatch(state, token, req).then(
      (result) => {
        send(res, result);
      },
      (err: unknown) => {
        state.unhandled.push(`500 ${req.method ?? ""} ${req.url ?? ""}: ${String(err)}`);
        send(res, { status: 500, json: { message: String(err) } });
      },
    );
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      resolveListen();
    });
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("假 GitHub 服务没拿到端口");
  state.apiBase = `http://127.0.0.1:${String(addr.port)}`;
  return {
    baseUrl: state.apiBase,
    state,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => {
          resolveClose();
        });
      }),
  };
}
