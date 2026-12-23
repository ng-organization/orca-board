// 工作组测试共用夹具：派角色走真的服务和 HTTP 接口层，但不起后台、不监听端口、不落盘。
// 设备上的命令、起终端、投放文件由 WiringCore 应答；额度由 `accounts` 给；时钟从 NOW 起，用 advanceMs 往前拨。
// 每次都是一份全新的空存储：关掉一份、拿它再起一份（restart），就是「改了表、换空数据目录重启」。
// 真后台（startServer）有没有照这样接上，由 work-group-spawn-gates.real-server.integration.test.ts 守。
import {
  API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, LOCAL_MACHINE_CODE, ListSlotsOutputSchema, ProjectIdSchema, WorkGroupDocGroupIdSchema,
  WorkGroupRosterDocSchema, parseJson, workGroupRosterDocName, type QuotaAccount, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { z } from "zod";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { createHttpApp } from "../api/http-app.ts";
import type { WorkGroupQuoteSync } from "../service/work-group-quote-sync.ts";
import { createWorkGroupService } from "../service/work-group-service.ts";
import { NOW, quota, quotaServiceOf } from "./work-group-account-test-fixture.ts";
import { FakeWorkGroupCore } from "./work-group-core-test-fixture.ts";
import { createMemoryBoard } from "./work-group-memory-board-test-fixture.ts";
import { WiringCore } from "./work-group-wiring-core-test-fixture.ts";

const LEAD = "m1:t1";
const ISSUE = 123456;
const PROJECT = ProjectIdSchema.parse("repo:0123456789abcdef");
const LOCAL_API = ["http", "://", "127.0.0.1:47821", API_PREFIX].join("");
/** 给 agy 配上模型核对命令；`toml` 接在它后面，开头可以继续写 [ai_programs.agy] 的行。 */
const AGY_MODELS = '[ai_programs.agy]\nmodel_check_command = ["agy", "models", "--plain"]\n';
/** 设备核对会问一句 pnpm 版本；WiringCore 见到 npm 就记成装依赖，这一句要除外。 */
export const VERSION_PROBE = ": pnpm --version";
/** 原话快照怎么同步另有测试守，这里一律当同步好了。 */
const QUOTES_SYNCED: WorkGroupQuoteSync = {
  ensureMachineQuoteSnapshot: () => Promise.resolve({ ok: true }), removeMachineQuoteSnapshot: () => Promise.resolve({ ok: true }),
  sendHubHeartbeat: () => Promise.resolve({ ok: true }), notifyOwnerConversationUpdated: () => undefined, close: () => undefined, dispose: () => undefined,
};

type HerdrPorts = { readonly client: HerdrClientPort; readonly dispatch: HerdrDispatchPort };

interface MemorySpawnOptions {
  /** 编排配置的本机覆盖层。 */
  readonly toml?: string;
  /** agy 各个号的额度；不给就是没接额度服务。 */
  readonly accounts?: readonly QuotaAccount[];
  /** 接着用这一份的假核心和假设备（重启，先把它关掉）；不给就新起一台，已有负责人终端 m1:t1。 */
  readonly restart?: MemorySpawn;
  /** 在 WiringCore 的端口外面再包一层。 */
  readonly wrap?: (ports: HerdrPorts) => HerdrPorts;
}

interface HttpReply { readonly status: number; readonly text: string }

export interface MemorySpawn {
  readonly core: FakeWorkGroupCore;
  readonly wiring: WiringCore;
  readonly configVersion: string;
  /** 服务端日志，每条一行 JSON。 */
  readonly logs: readonly string[];
  readonly send: (method: "GET" | "POST", path: string, body?: unknown, token?: string) => Promise<HttpReply>;
  readonly startGroup: (issueNumber?: number, leadTerminalId?: string) => Promise<string>;
  readonly spawn: (groupId: string, body: Readonly<Record<string, unknown>>) => Promise<HttpReply>;
  /** 绑在 `groupId` 组里的角色凭证。 */
  readonly roleToken: (role: string, groupId: string) => string;
  readonly roster: (groupId: string) => WorkGroupRosterDoc;
  /** 拒派后不该留下的东西：起过的终端（带不带角色标签都算）、投放的文件、投放目录与 worktree，以及名额。 */
  readonly leftovers: () => Promise<{ readonly terminals: readonly string[]; readonly sideEffects: readonly string[]; readonly slots: readonly string[] }>;
  readonly advanceMs: (ms: number) => void;
  readonly close: () => Promise<void>;
}

const running: MemorySpawn[] = [];

/** 放进 afterEach：关掉本条用例起过、还没关的。 */
export async function closeMemorySpawns(): Promise<void> {
  while (running.length > 0) await running.pop()?.close();
}

async function newMachines(): Promise<Pick<MemorySpawn, "core" | "wiring">> {
  const core = new FakeWorkGroupCore("/work");
  await core.addTerminal(LEAD);
  return { core, wiring: new WiringCore(core) };
}

function recordingLogger(logs: string[]): ServerLogger {
  const record = (level: string) => (event: string, fields?: Record<string, unknown>) => { logs.push(JSON.stringify({ level, event, fields })); };
  return { ...createNoopLogger(), debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") };
}

function requester(app: ReturnType<typeof createHttpApp>, ownerToken: string): MemorySpawn["send"] {
  return async (method, path, body, token = ownerToken) => {
    const res = await app.request(`${API_PREFIX}${path}`, {
      method,
      headers: {
        host: "127.0.0.1", [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, text: await res.text() };
  };
}

export async function startMemorySpawn(options: MemorySpawnOptions = {}): Promise<MemorySpawn> {
  const { core, wiring } = options.restart ?? await newMachines();
  const { client, dispatch } = options.wrap?.(wiring) ?? wiring;
  const logs: string[] = [];
  const logger = recordingLogger(logs);
  const orchestration = await loadOrchestrationConfig({ localOverrideToml: `${AGY_MODELS}${options.toml ?? ""}\n` });
  const { store, authService, boardService, ownerToken, close: closeBoard } = createMemoryBoard(client, logger);
  let nowMs = NOW;
  const service = createWorkGroupService({
    herdrClient: client, herdrDispatch: dispatch, boardService, store, authService, logger, now: () => new Date(nowMs),
    configVersion: orchestration.version, roles: orchestration.roles, aiPrograms: orchestration.aiPrograms, workflow: orchestration.workflow,
    accountBindings: orchestration.accountBindings, supervisorLimits: orchestration.limits, quoteSync: QUOTES_SYNCED,
    getApiBaseUrl: () => LOCAL_API, allowInsecureRemoteSpawnUrl: true,
    ...(options.accounts !== undefined ? { quotaService: quotaServiceOf(quota({ agy: options.accounts })) } : {}),
  });
  const send = requester(createHttpApp({ authService, boardService, workGroupService: service, logger, sseHeartbeatSeconds: 30 }), ownerToken);
  let closed = false;
  const env: MemorySpawn = {
    core, wiring, configVersion: orchestration.version, logs, send,
    startGroup: async (issueNumber = ISSUE, leadTerminalId = LEAD) => {
      const res = await send("POST", "/work-groups", { projectId: PROJECT, issueNumber, leadTerminalId });
      if (res.status !== 200) throw new Error(`workGroups.start answered HTTP ${String(res.status)}: ${res.text}`);
      return parseJson(res.text, z.looseObject({ groupId: z.string() })).groupId;
    },
    spawn: (groupId, body) => send("POST", `/work-groups/${groupId}/spawn`, body),
    roleToken: (role, groupId) => authService.issueCredential({
      kind: "role", role, machineCode: LOCAL_MACHINE_CODE, projectId: PROJECT, workGroupId: `${LOCAL_MACHINE_CODE}:${groupId}`, issueNumber: ISSUE,
    }).token,
    roster: (groupId) => WorkGroupRosterDocSchema.parse(core.readDoc(workGroupRosterDocName(WorkGroupDocGroupIdSchema.parse(groupId))).value),
    leftovers: async () => {
      const { slots } = parseJson((await send("GET", "/slots")).text, ListSlotsOutputSchema);
      return {
        terminals: wiring.spawn.runs.map((run) => run.params.argv.join(" ")),
        sideEffects: wiring.sideEffects().filter((effect) => !effect.endsWith(VERSION_PROBE)),
        slots: slots.flatMap((slot) => [...slot.holders, ...slot.queue].map((entry) => entry.holder)),
      };
    },
    advanceMs: (ms) => { nowMs += ms; },
    close: async () => {
      if (closed) return;
      closed = true;
      service.close();
      core.detach();
      await closeBoard();
    },
  };
  running.push(env);
  await boardService.start();
  return env;
}

/** 一条 [[account_bindings]]：`machineId` 是 herdr-core 设备编号或 m1，`extra` 是追加的行。 */
export function bindingToml(machineId: string, alias: string, adapter: string, ref: string, ...extra: readonly string[]): string {
  return [
    "[[account_bindings]]", `machine_id = "${machineId}"`, `account_alias = "${alias}"`, `adapter = "${adapter}"`, `account_ref = "${ref}"`, ...extra, "",
  ].join("\n");
}
