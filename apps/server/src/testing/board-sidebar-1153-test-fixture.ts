// #1153 验收夹具（左栏：一直在干活的负责人被误标停住、窄屏时间挤掉名字、手工旁活只显示数字）。
// 真后台 startServer + #1124 的内存假 herdr-core（SceneCore，时钟由测试拨 core.clock.nowMs）；项目一律叫 orca-board。
// agy 终端（agy-swap 起的）各有自己的工作目录 /work/repo/<地址>；假会话定位按工作目录指到它自己的 agy 对话记录
// <home>/.gemini/antigravity/brain/<会话>/.system_generated/logs/transcript.jsonl。对话记录「最近一次更新」= 末尾那条记录的
// created_at，同时把文件修改时间拨到同一刻；后台库里也照「以前定位过」记一条当前会话（last_activity_at 同为那一刻）。
// 测试只读看板快照 JSON（按字段名取值），不碰工人内部函数；中文名字与文案由测试文件给（产品源码规则：中文只写在词典和测试文件里）。
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentIdSchema, ConversationSessionIdSchema, type ProjectSummary } from "@orca-board/contract";
import { loadServerConfig } from "../adapters/config.ts";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { bootWithBoardClock } from "../board-browser-test-fixture.ts";
import { startServer, type RunningServer, type StartServerOptions } from "../index.ts";
import { loadServerOrchestrationConfig } from "../server-bootstrap.ts";
import { MIN, REPO_PROJECT_ID, SceneCore, iso, plantGroup, terminal } from "../service/board-activity-1124-test-fixture.ts";

const PROJECT_NAME = "orca-board";
const AGY_ARGV = ["agy-swap", "run", "3", "--no-failover", "--", "--model", "gemini-helium-high"] as const;
const cwdOf = (address: string): string => `/work/repo/${address}`;

/** agy-swap 起的 agy 终端：在 /work/repo/<地址> 里一直 working（status_ms 由 patch 给），当前主进程是 agy-swap。 */
export function agyTerminal(address: string, patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  const cwd = cwdOf(address);
  return terminal(address, {
    argv: [...AGY_ARGV], cwd, pid: null, status: { state: "working", app: "agy" },
    foreground: { pid: 0, name: "agy-swap", argv: [...AGY_ARGV], cwd }, ...patch,
  });
}

const RESOLVER: NonNullable<StartServerOptions["projectResolver"]> = {
  resolveProject: (): Promise<ProjectSummary> =>
    Promise.resolve({ kind: "remote_repo", id: REPO_PROJECT_ID, machineCode: null, name: PROJECT_NAME }),
  lookupRemoteRepo: (projectId) => Promise.resolve(projectId === REPO_PROJECT_ID ? "github.com/acme/orca-board" : null),
  clearCache: () => undefined,
};

const sessionIdOf = (address: string): string => `sess-1153-${address}`;

function transcriptStep(stepIndex: number, atMs: number): string {
  const step = {
    step_index: stepIndex, type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", created_at: iso(atMs),
    content: `progress report ${String(stepIndex)}`,
  };
  return `${JSON.stringify(step)}\n`;
}

export interface SceneSpec {
  readonly terminals: readonly HerdrTerminal[];
  /** 有 agy 对话记录的终端地址 → 记录最近一次更新的时刻（毫秒）；没列出的终端定位不到对话记录。 */
  readonly transcripts?: Readonly<Record<string, number>>;
  /** 起服务时后台的时钟；起完后停在 `settleAtMs`。 */
  readonly bootAtMs: number;
  readonly settleAtMs: number;
  readonly distDir?: string;
  /** 组号标签为 GROUP 的负责人终端地址（名册里的 m1:<地址>）；不给则不放工作组名册。 */
  readonly leadAddress?: string;
}

export interface SidebarScene {
  readonly server: RunningServer;
  readonly core: SceneCore;
  /** 往终端 `address` 的对话记录末尾追加一条 `atMs` 时刻的记录，并把文件修改时间拨到 `atMs`。 */
  readonly appendTranscript: (address: string, atMs: number) => void;
  readonly close: () => Promise<void>;
}

interface Transcripts {
  readonly fileOf: Map<string, string>;
  readonly steps: Map<string, number>;
}

function writeStep(t: Transcripts, address: string, atMs: number): void {
  const file = t.fileOf.get(address);
  if (file === undefined) throw new Error(`scene has no conversation record for ${address}`);
  const next = (t.steps.get(address) ?? 0) + 1;
  t.steps.set(address, next);
  appendFileSync(file, transcriptStep(next, atMs));
  utimesSync(file, atMs / 1_000, atMs / 1_000);
}

function locatorFor(t: Transcripts): SessionLocatorPort {
  return {
    locate: (target) => {
      const address = [...t.fileOf.keys()].find((a) => cwdOf(a) === target.cwd);
      const file = address === undefined ? undefined : t.fileOf.get(address);
      if (address === undefined || file === undefined) return Promise.resolve({ kind: "empty" });
      const sessionId = ConversationSessionIdSchema.parse(sessionIdOf(address));
      return Promise.resolve({ kind: "located", session: { provider: "agy", sessionId, filePath: file, fullFilePath: null, fileExists: true } });
    },
  };
}

function plantTranscripts(home: string, spec: SceneSpec): Transcripts {
  const t: Transcripts = { fileOf: new Map(), steps: new Map() };
  for (const [address, atMs] of Object.entries(spec.transcripts ?? {})) {
    const file = join(home, ".gemini", "antigravity", "brain", sessionIdOf(address), ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    t.fileOf.set(address, file);
    writeStep(t, address, atMs - 30 * MIN);
    writeStep(t, address, atMs);
  }
  return t;
}

function rememberSessions(server: RunningServer, t: Transcripts, spec: SceneSpec): void {
  for (const [address, file] of t.fileOf) {
    server.store.upsertConversationSession({
      agentId: AgentIdSchema.parse(`m1:${address}`), sessionId: ConversationSessionIdSchema.parse(sessionIdOf(address)),
      provider: "agy", filePath: file, fullFilePath: null, nowIso: iso(spec.transcripts?.[address] ?? spec.bootAtMs),
      markCurrent: true, recordActivity: true,
    });
  }
}

/** 起一套新后台：终端、对话记录、时钟照 `spec`；起完先推一次重连快照，再把时钟停在 settleAtMs。 */
export async function bootSidebarScene(spec: SceneSpec): Promise<SidebarScene> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-1153-")));
  const home = join(root, "home");
  const transcripts = plantTranscripts(home, spec);
  const core = new SceneCore(spec.terminals);
  core.clock.nowMs = spec.bootAtMs;
  const configOptions = {
    env: { ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data") },
    homeDir: home,
  };
  const orchestration = await loadServerOrchestrationConfig(loadServerConfig(configOptions), { configOptions });
  if (spec.leadAddress !== undefined) plantGroup(core, orchestration.version, [], []);
  let server: RunningServer | null = null;
  const close = async (): Promise<void> => {
    if (server !== null) await server.stop();
    rmSync(root, { recursive: true, force: true });
  };
  try {
    server = await bootWithBoardClock((now) => startServer({
      ...(spec.distDir !== undefined ? { boardDistDir: spec.distDir } : {}), now, configOptions,
      herdrClient: core.client, herdrDispatch: core.base.dispatch, projectResolver: RESOLVER, sessionLocator: locatorFor(transcripts),
    }), () => new Date(core.clock.nowMs));
    rememberSessions(server, transcripts, spec);
    core.clock.nowMs = spec.settleAtMs;
    await core.reconnect();
    await server.serviceParts.boardStallJudgementService?.runRound();
    return { server, core, appendTranscript: (address, atMs) => { writeStep(transcripts, address, atMs); }, close };
  } catch (err: unknown) {
    await close();
    throw err;
  }
}

/** 拨一下：推一次重连快照、让后台轮一遍机器并跑一轮停住判定。 */
export async function nudgeScene(scene: SidebarScene): Promise<void> {
  await scene.core.reconnect();
  await scene.server.boardService.pollMachinesOnce();
  await scene.server.serviceParts.boardStallJudgementService?.runRound();
}
