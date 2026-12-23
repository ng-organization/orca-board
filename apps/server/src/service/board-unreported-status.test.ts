import { AgentIdSchema, type AgentId } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { createSqliteStore, type StoragePort } from "../adapters/sqlite-store.ts";
import {
  FakeHerdrClient,
  agentView,
  boxMachine,
  createClock,
  startBoard,
} from "./board-service-agent-writes-test-fixture.ts";
import type { BoardService } from "./board-service.ts";

// 看板什么时候把一个 AI 显示成「不报状态」（unreported）：
// - 第 16 行：活着、认得出是 AI、状态是空的，不管这个终端以前报没报过。
// - 第 15 行：退出码、信号都没有，原因也没有、看板不认识或者只说 exited；这一行留在看板上，到保留时间才清。
// 只看外面看得到的：看板列表、推给页面的事件、存档还在不在。

const LOCAL_AI = AgentIdSchema.parse("m1:t1");
const REMOTE_AI = AgentIdSchema.parse("m2:t2");
const HOUR_MS = 3_600_000;
const RETENTION_MS = 24 * HOUR_MS;

const ZSH = { pid: 10, name: "zsh", argv: ["-zsh"], cwd: "/work/alpha" };
const CLAUDE = { pid: 20, name: "claude", argv: ["claude"], cwd: "/work/alpha" };
const CODEX = { pid: 30, name: "codex", argv: ["codex"], cwd: "/work/alpha" };

interface ExitFacts {
  readonly exit_code: number | null;
  readonly signal: number | null;
  readonly reason: string | null;
}

const UNKNOWN_EXITS: readonly { readonly what: string; readonly exit: ExitFacts }[] = [
  { what: "退出码、信号、原因都没拿到", exit: { exit_code: null, signal: null, reason: null } },
  { what: "只有一个看板不认识的原因", exit: { exit_code: null, signal: null, reason: "some_future_reason" } },
  { what: "原因是 exited、退出码和信号都没有", exit: { exit_code: null, signal: null, reason: "exited" } },
];

let store: StoragePort;
let clock: ReturnType<typeof createClock>;
let running: BoardService[];

beforeEach(() => {
  store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  clock = createClock();
  running = [];
});

afterEach(async () => {
  for (const service of running) await service.stop();
  store.close();
  vi.useRealTimers();
});

async function boot(herdr: FakeHerdrClient): Promise<BoardService> {
  const service = await startBoard({ store, herdr, clock });
  running.push(service);
  return service;
}

async function shutDown(service: BoardService): Promise<void> {
  await service.stop();
  running = running.filter((s) => s !== service);
}

/** 一个 shell 终端，里面跑着报「在干活」的 Claude。 */
function claudeInShell(patch: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: "t1", name: null, parent: null, labels: {}, argv: ["zsh"], cwd: "/work/alpha",
    state: "live", created_ms: clock.ms - HOUR_MS, title: "", turn: 1, reported: true,
    status: { state: "working", app: "claude-code" }, status_ms: clock.ms - 60_000,
    foreground: CLAUDE, ...patch,
  };
}

/** 远端机器上直接起的 Claude。 */
function remoteClaude(): HerdrTerminal {
  return claudeInShell({
    address: "box/t2", argv: ["claude"], cwd: "/srv/beta", foreground: { ...CLAUDE, cwd: "/srv/beta" },
  });
}

function statusOf(service: BoardService, agentId: AgentId = LOCAL_AI): string | null {
  return agentView(service, agentId)?.status ?? null;
}

function clearStatus(herdr: FakeHerdrClient): Promise<void> {
  return herdr.emit("status", "t1", { status: null, reported: true, status_ms: clock.ms });
}

function report(herdr: FakeHerdrClient, state: "working" | "done"): Promise<void> {
  clock.ms += 1_000;
  return herdr.emit("status", "t1", { status: { state, app: "codex" }, reported: true, status_ms: clock.ms });
}

function finish(herdr: FakeHerdrClient, address: string, exit: ExitFacts): Promise<void> {
  return herdr.emit("finished", address, { ...exit, finished_ms: clock.ms });
}

function eventKindsAfter(seq: number): readonly string[] {
  return store.listBoardEventsAfter(seq).map((ev) => ev.kind);
}

// 第 16 行：前一个 AI 报过状态，同一个 shell 里又起一个不报状态的 AI
it("第 16 行：从后台刚起时的第一份清单进来：显示 unreported；它一报状态，马上照报的显示", async () => {
  const herdr = new FakeHerdrClient([], [claudeInShell({ status: null, foreground: CODEX })]);
  const service = await boot(herdr);
  expect(statusOf(service)).toBe("unreported");

  await report(herdr, "working");
  expect(statusOf(service)).toBe("working");
});

it("第 16 行：从事件进来（清状态、退回 shell、再起一个）：显示 unreported；它一报状态，马上照报的显示", async () => {
  const herdr = new FakeHerdrClient([], [claudeInShell()]);
  const service = await boot(herdr);
  await clearStatus(herdr);
  await herdr.emit("foreground", "t1", ZSH);
  await herdr.emit("foreground", "t1", CODEX);
  expect(statusOf(service)).toBe("unreported");

  await report(herdr, "working");
  expect(statusOf(service)).toBe("working");
  await report(herdr, "done");
  expect(statusOf(service)).toBe("new_reply");
  service.markAgentRead(LOCAL_AI);
  expect(statusOf(service), "说完、看过的 AI 是空着，不是不报状态").toBe("idle");
});

it("第 16 行：活着的 AI 自己把状态清空、进程没变：缓冲过后显示 unreported；它重新报状态，马上照报的显示", async () => {
  vi.useFakeTimers();
  const herdr = new FakeHerdrClient([], [
    claudeInShell({ argv: ["codex"], foreground: CODEX, status: { state: "working", app: "codex" } }),
  ]);
  const service = await boot(herdr);
  await clearStatus(herdr);
  await vi.advanceTimersByTimeAsync(1_100);
  expect(statusOf(service)).toBe("unreported");

  await report(herdr, "working");
  expect(statusOf(service)).toBe("working");
});

it("第 16 行：照旧：状态刚清空、缓冲时间之内，显示不变，也不给页面推事件", async () => {
  vi.useFakeTimers();
  const herdr = new FakeHerdrClient([], [claudeInShell()]);
  const service = await boot(herdr);
  const seqBefore = store.getEventRetentionBounds().latestSeq;
  await clearStatus(herdr);
  await vi.advanceTimersByTimeAsync(900);
  expect(statusOf(service)).toBe("working");
  expect(eventKindsAfter(seqBefore)).toEqual([]);
});

it("第 16 行：照旧：AI 退回 shell 以后不当 AI 列，只当普通终端", async () => {
  const herdr = new FakeHerdrClient([], [claudeInShell()]);
  const service = await boot(herdr);
  await clearStatus(herdr);
  await herdr.emit("foreground", "t1", ZSH);
  expect(statusOf(service)).toBeNull();
  const terminals = service.listAgents({ kind: "owner" }).projects.flatMap((p) => p.terminals ?? []);
  expect(terminals.map((t) => t.id)).toEqual(["m1:t1"]);
});

// 第 15 行：不知道怎么退的 AI
it.each(UNKNOWN_EXITS)("第 15 行：$what：不从看板上消失，存档不删，状态是 unreported", async ({ exit }) => {
  const herdr = new FakeHerdrClient([], [claudeInShell()]);
  const service = await boot(herdr);
  const seqBefore = store.getEventRetentionBounds().latestSeq;
  await finish(herdr, "t1", exit);

  expect(statusOf(service)).toBe("unreported");
  expect(store.getAgentRecord(LOCAL_AI)).not.toBeNull();
  expect(eventKindsAfter(seqBefore)).not.toContain("agent_removed");
});

it.each(UNKNOWN_EXITS)("第 15 行：$what：留够保留时间才清，清掉以后不再冒出来", async ({ exit }) => {
  const herdr = new FakeHerdrClient([], [claudeInShell()]);
  const service = await boot(herdr);
  const finishedMs = clock.ms;
  await finish(herdr, "t1", exit);

  clock.ms = finishedMs + RETENTION_MS - 60_000;
  service.pruneExpiredCrashesOnce();
  expect(statusOf(service), "离保留时间还差一分钟").toBe("unreported");

  clock.ms = finishedMs + RETENTION_MS;
  service.pruneExpiredCrashesOnce();
  expect(statusOf(service), "到了保留时间").toBeNull();
  expect(store.getAgentRecord(LOCAL_AI)).toBeNull();

  herdr.terminals = [claudeInShell({ state: "finished", ...exit, finished_ms: finishedMs, status: null, foreground: null })];
  await service.pollMachinesOnce();
  expect(statusOf(service), "清单里还有这个退出的终端").toBeNull();
});

it.each(UNKNOWN_EXITS)("第 15 行：$what：后台重启以后还在，状态不变成出错（清单里还有它的、远端连不上只能靠存档的）", async ({ exit }) => {
  const herdr = new FakeHerdrClient([boxMachine("connected")], [claudeInShell(), remoteClaude()]);
  const before = await boot(herdr);
  const finishedMs = clock.ms;
  await finish(herdr, "t1", exit);
  await finish(herdr, "box/t2", exit);
  await shutDown(before);

  clock.ms += 60_000;
  const after = await boot(new FakeHerdrClient(
    [boxMachine("unreachable")],
    [claudeInShell({ state: "finished", ...exit, finished_ms: finishedMs, status: null, foreground: null })],
  ));
  expect({ listed: statusOf(after, LOCAL_AI), archivedOnly: statusOf(after, REMOTE_AI) })
    .toEqual({ listed: "unreported", archivedOnly: "unreported" });
});

it.each<{ readonly what: string; readonly exit: ExitFacts }>([
  { what: "退出码 0", exit: { exit_code: 0, signal: null, reason: "exited" } },
  { what: "正常关停信号", exit: { exit_code: null, signal: 15, reason: "signaled" } },
  { what: "只有已知的正常原因", exit: { exit_code: null, signal: null, reason: "server_stop" } },
])("第 15 行：照旧：正常退出（$what）的从看板上消失，存档删掉", async ({ exit }) => {
  const herdr = new FakeHerdrClient([], [claudeInShell()]);
  const service = await boot(herdr);
  await finish(herdr, "t1", exit);
  expect(statusOf(service)).toBeNull();
  expect(store.getAgentRecord(LOCAL_AI)).toBeNull();
});

it.each<{ readonly what: string; readonly exit: ExitFacts }>([
  { what: "退出码不是 0", exit: { exit_code: 1, signal: null, reason: "exited" } },
  { what: "被强杀的信号", exit: { exit_code: null, signal: 9, reason: "signaled" } },
  { what: "只有已知的异常原因", exit: { exit_code: null, signal: null, reason: "holder_lost" } },
  { what: "有退出码、原因不认识", exit: { exit_code: 1, signal: null, reason: "some_future_reason" } },
])("第 15 行：照旧：已知的异常退出（$what）显示出错", async ({ exit }) => {
  const herdr = new FakeHerdrClient([], [claudeInShell()]);
  const service = await boot(herdr);
  await finish(herdr, "t1", exit);
  expect(statusOf(service)).toBe("error");
});

it("第 15 行：照旧：先是不知道怎么退的，重新起来以后又异常退出，后台重启、只能靠存档时显示出错", async () => {
  const herdr = new FakeHerdrClient([boxMachine("connected")], [remoteClaude()]);
  const before = await boot(herdr);
  await finish(herdr, "box/t2", { exit_code: null, signal: null, reason: null });
  clock.ms += 1_000;
  await herdr.emit("restarted", "box/t2", remoteClaude());
  expect(statusOf(before, REMOTE_AI)).toBe("working");
  await finish(herdr, "box/t2", { exit_code: 1, signal: null, reason: "exited" });
  await shutDown(before);

  const after = await boot(new FakeHerdrClient([boxMachine("unreachable")], []));
  expect(statusOf(after, REMOTE_AI)).toBe("error");
});
