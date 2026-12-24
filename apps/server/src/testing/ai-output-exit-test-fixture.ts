// AI 出口清洗测试共用夹具：真的 HTTP 端口、真的日志文件、真的凭证；接口背后的服务照测试给的话来答。
// 日志从 createFileLogger 建，机器名在 createHttpApp 之后才登记，跟真后台的先后一样。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson,
  type ContractProcedureEntry, type Identity, type IdentityKind,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { z } from "zod";
import { createFileLogger, type ServerLogger } from "../adapters/logger.ts";
import { createHttpApp, loadPartRoutes } from "../api/http-app.ts";
import { closeHttpServerGracefully, listenHttpServer } from "../server-lifecycle.ts";
import { createQuestionService } from "../service/question-service.ts";
import { createRecentErrorsService } from "../service/recent-errors-service.ts";
import type { WorkJournalService } from "../service/work-journal-service.ts";
import type { ServicePartDeps } from "../service/service-parts.ts";
import { createWorkGroupAnswerService } from "../service/work-group-answer-service.ts";
import { createWorkGroupService } from "../service/work-group-service.ts";
import { GROUP, PATH_VALUES, PROJECT } from "./ai-output-exit-samples-test-fixture.ts";
import { FakeWorkGroupCore } from "./work-group-core-test-fixture.ts";
import { createMemoryBoard } from "./work-group-memory-board-test-fixture.ts";

/** 服务这一次怎么答：返回什么就答什么，抛什么就抛什么。 */
type Answer = () => unknown;

export interface ExitReply {
  readonly status: number;
  readonly text: string;
  readonly body: unknown;
}

interface ExitHarness {
  readonly logger: ServerLogger;
  /** 之后接口背后的服务都这么答；不设就是真服务。 */
  readonly answerWith: (answer: Answer) => void;
  readonly call: (entry: ContractProcedureEntry, caller: IdentityKind | null, body?: unknown) => Promise<ExitReply>;
  /** 诊断日志落盘的原文，一行一条。 */
  readonly diagnosticLines: () => readonly string[];
}

const IDENTITIES: Readonly<Record<IdentityKind, Identity>> = {
  owner: { kind: "owner" },
  role: { kind: "role", role: "lead", machineCode: "m1", projectId: PROJECT, workGroupId: `m1:${GROUP}`, issueNumber: 123456 },
  standalone_agent: { kind: "standalone_agent", machineCode: "m1", agentId: "m1:t1" },
};

const cleanups: (() => Promise<void> | void)[] = [];

/** 放进 afterEach：停掉本条用例起过的服务，删掉日志目录。 */
export async function closeExitHarnesses(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

/** `only` 里的方法（不给就是全部）改由 `current()` 来答；它给 null 时照旧走真服务。 */
function answerFor<T extends object>(target: T, current: () => Answer | null, only?: ReadonlySet<string | symbol>): T {
  return new Proxy(target, {
    get: (real, name): unknown => {
      const member: unknown = Reflect.get(real, name, real);
      if (typeof member !== "function") return member;
      const answer = only === undefined || only.has(name) ? current() : null;
      if (answer !== null) return () => answer();
      return (...args: readonly unknown[]): unknown => Reflect.apply(member, real, args);
    },
  });
}

function openLogger(): { readonly logger: ServerLogger; readonly diagnosticLines: () => readonly string[] } {
  const logDir = mkdtempSync(join(tmpdir(), "orca-ai-exit-"));
  cleanups.push(() => { rmSync(logDir, { recursive: true, force: true }); });
  const maxBytes = 8 * 1024 * 1024;
  const logger = createFileLogger({
    logDir, ringBufferSize: 10, maxDiagnosticFileBytes: maxBytes, maxDiagnosticFiles: 2,
    maxOperationFileBytes: maxBytes, maxOperationFiles: 2, maxUsageFileBytes: maxBytes, maxUsageFiles: 2,
    sanitizerContext: { homeDir: "/srv/people/alice", hostName: "secret-workstation" },
  });
  // 先写一行，读的时候文件一定在。
  logger.info("exit_harness_started");
  const file = join(logDir, "diagnostic.jsonl");
  return { logger, diagnosticLines: () => readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0) };
}

export async function startExitHarness(): Promise<ExitHarness> {
  const { logger, diagnosticLines } = openLogger();
  const core = new FakeWorkGroupCore("/tmp/orca-ai-exit");
  const board = createMemoryBoard(core.client, logger);
  const { authService, boardService, store, eventBus } = board;
  const recentErrorsService = createRecentErrorsService({ logger });
  const { version, roles } = await loadOrchestrationConfig();
  const workGroupService = createWorkGroupService({
    herdrClient: core.client, herdrDispatch: core.dispatch, boardService, store, authService, configVersion: version, roles, logger,
  });
  await boardService.start();
  let answer: Answer | null = null;
  const current = (): Answer | null => answer;
  const answerService = createWorkGroupAnswerService({
    herdrClient: core.client, herdrDispatch: core.dispatch, boardService, store, eventBus, logger, now: () => new Date(),
  });
  // 照真后台的样子收全部路由小文件；鉴权之外的服务只给它们眼下用到的，新的小文件要用别的就在这里补。
  const partRoutes = await loadPartRoutes({
    deps: z.custom<ServicePartDeps>().parse({ authService, logger, recentErrorsService }),
    services: {
      workGroupAnswerService: answerFor(answerService, current),
      workJournalService: answerFor(z.custom<WorkJournalService>().parse({ note() {}, listByIssue() {}, listByTime() {}, listOpen() {} }), current),
    },
  });
  const app = createHttpApp({
    authService, logger, recentErrorsService, partRoutes, sseHeartbeatSeconds: 30,
    boardService: answerFor(boardService, current, new Set(["listAgents"])),
    workGroupService: answerFor(workGroupService, current),
    questionService: answerFor(createQuestionService({ boardService, store, logger }), current),
  });
  const { server, boundPort } = await listenHttpServer((req) => app.fetch(req), "127.0.0.1", 0);
  cleanups.push(async () => {
    await closeHttpServerGracefully(server, 1_000);
    workGroupService.close();
    await board.close();
  });
  const call: ExitHarness["call"] = async ({ procedure }, caller, body) => {
    const { method, path = "" } = procedure["~orpc"].route;
    const url = path.replace(/\{(\w+)\}/gu, (hole, name: string) => PATH_VALUES[name] ?? hole);
    // GET 带不了请求体，入参放进查询串。
    const asQuery = method === "GET" && body !== undefined;
    const query = asQuery ? `?${new URLSearchParams(Object.entries(z.record(z.string(), z.coerce.string()).parse(body))).toString()}` : "";
    const sent = asQuery ? undefined : body;
    const res = await fetch(`http://127.0.0.1:${String(boundPort)}${API_PREFIX}${url}${query}`, {
      method: method ?? "POST",
      headers: {
        [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION,
        ...(caller !== null ? { authorization: `Bearer ${authService.issueCredential(IDENTITIES[caller]).token}` } : {}),
        ...(sent !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(sent !== undefined ? { body: JSON.stringify(sent) } : {}),
    });
    const text = await res.text();
    return { status: res.status, text, body: parseJson(text, z.unknown()) };
  };
  return { logger, answerWith: (next) => { answer = next; }, call, diagnosticLines };
}
