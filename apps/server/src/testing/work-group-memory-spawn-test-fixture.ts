// 工作组测试共用夹具：派角色走真的服务和 HTTP 接口层，但不起后台、不监听端口、不落盘。
// 设备上的命令、起终端、投放文件由 WiringCore 应答；额度由 `accounts` 给；时钟从 NOW 起，用 advanceMs 往前拨。
// 每次都是一份全新的空存储：关掉一份、拿它再起一份（restart），就是「改了表、换空数据目录重启」。
// 真后台（startServer）有没有照这样接上，由 work-group-spawn-gates.real-server.integration.test.ts 守。
import {
  API_PREFIX, ListSlotsOutputSchema, WorkGroupDocGroupIdSchema, parseJson, type QuotaAccount, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { loadOrchestrationConfig, type LoadedOrchestrationConfig } from "@orca-board/host-runtime";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import type { WorkGroupQuoteSync } from "../service/work-group-quote-sync.ts";
import { createWorkGroupService } from "../service/work-group-service.ts";
import { NOW, quota, quotaServiceOf } from "./work-group-account-test-fixture.ts";
import { FakeWorkGroupCore } from "./work-group-core-test-fixture.ts";
import { mountMemoryApp, type MemoryApp } from "./work-group-memory-app-test-fixture.ts";
import { createMemoryBoard } from "./work-group-memory-board-test-fixture.ts";
import { LEAD, rosterOf } from "./work-group-memory-service-test-fixture.ts";
import { WiringCore } from "./work-group-wiring-core-test-fixture.ts";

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
  /** 读完配置后改一下再交给服务：测那些读配置时的检查挡不到的表。 */
  readonly tables?: (loaded: LoadedOrchestrationConfig) => LoadedOrchestrationConfig;
  /** 起旁活要用的状态目录。 */
  readonly stateDir?: string;
}

export interface MemorySpawn extends MemoryApp {
  readonly core: FakeWorkGroupCore;
  readonly wiring: WiringCore;
  readonly configVersion: string;
  /** 服务端日志，每条一行 JSON。 */
  readonly logs: readonly string[];
  readonly spawn: (groupId: string, body: Readonly<Record<string, unknown>>) => ReturnType<MemoryApp["send"]>;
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

export async function startMemorySpawn(options: MemorySpawnOptions = {}): Promise<MemorySpawn> {
  const { core, wiring } = options.restart ?? await newMachines();
  const { client, dispatch } = options.wrap?.(wiring) ?? wiring;
  const logs: string[] = [];
  const logger = recordingLogger(logs);
  const loaded = await loadOrchestrationConfig({ localOverrideToml: `${AGY_MODELS}${options.toml ?? ""}\n` });
  const orchestration = options.tables?.(loaded) ?? loaded;
  const { store, authService, boardService, ownerToken, close: closeBoard } = createMemoryBoard(client, logger);
  let nowMs = NOW;
  const service = createWorkGroupService({
    herdrClient: client, herdrDispatch: dispatch, boardService, store, authService, logger, now: () => new Date(nowMs),
    configVersion: orchestration.version, roles: orchestration.roles, aiPrograms: orchestration.aiPrograms, workflow: orchestration.workflow,
    accountBindings: orchestration.accountBindings, supervisorLimits: orchestration.limits, quoteSync: QUOTES_SYNCED,
    getApiBaseUrl: () => LOCAL_API, allowInsecureRemoteSpawnUrl: true,
    ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
    ...(options.accounts !== undefined ? { quotaService: quotaServiceOf(quota({ agy: options.accounts })) } : {}),
  });
  const app = mountMemoryApp({ boardService, logger, authService, service, ownerToken });
  let closed = false;
  const env: MemorySpawn = {
    ...app, core, wiring, configVersion: orchestration.version, logs,
    spawn: (groupId, body) => app.send("POST", `/work-groups/${groupId}/spawn`, body),
    roster: (groupId) => rosterOf(core, WorkGroupDocGroupIdSchema.parse(groupId)),
    leftovers: async () => {
      const { slots } = parseJson((await app.send("GET", "/slots")).text, ListSlotsOutputSchema);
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
