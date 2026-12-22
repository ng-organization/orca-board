import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema, LOCAL_MACHINE_CODE, RemoteRepoProjectIdSchema, TerminalIdSchema,
  type ListAgentSlashCommandsOutput, type SlashCommand,
} from "@orca-board/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { HerdrRpcError } from "../adapters/herdr-rpc-protocol.ts";
import type { HerdrClientPort, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createAgentSlashCommandsService, type AgentSlashCommandsService } from "./agent-slash-commands-service.ts";
import type { AgentRuntimeTarget, BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import { createOwnerSendService } from "./owner-send-service.ts";
import { StagedImageStore } from "./staged-image-store.ts";

// #1173 验收标准第 1 条（后台这一层）和第 3 条的发送一半。
// 每个用例在临时目录里造一个工作区和一个家目录，HOME 指向这个临时家目录，绝不读本机真实的 ~/.gemini、~/.agents。
// 假 herdr-core 的 machine.exec 在本机真的跑后台要它跑的程序（工作目录照给，HOME 换成临时家目录），
// 所以后台不论直接读文件还是经 herdr-core 在那台机器上跑脚本，读到的都是这里造的目录。
// 技能目录覆盖先后照工单：工作区 .agents/skills/ > ~/.gemini/config/skills/ 与 skills.json 登记的目录
// > ~/.gemini/antigravity-cli/skills/ 与 ~/.gemini/skills/ > ~/.agents/skills/。

const AGY_ID = AgentIdSchema.parse("m1:t7");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef11731173");
const CHAT_BUILTINS = ["compact", "clear", "new", "grill-me", "plan", "boost", "goal", "btw", "learn", "skills", "effort"];
const TUI_ONLY = ["config", "theme", "mcp", "resume", "permissions", "diff", "rewind"];

interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly work: string;
}

let box: Sandbox;

function writeSkill(dir: string, name: string, description: string, extra: Readonly<Record<string, string>> = {}): void {
  const skillDir = join(dir, name);
  mkdirSync(skillDir, { recursive: true });
  const lines = Object.entries({ name, description, ...extra }).map(([key, value]) => `${key}: ${value}`);
  writeFileSync(join(skillDir, "SKILL.md"), `---\n${lines.join("\n")}\n---\n\n# ${name}\n\nSKILL_BODY_1173 do the work.\n`, "utf8");
}

/** Lays out every skill folder agy reads, with same-named skills at different levels. */
function layOutSkillFolders({ home, work }: Sandbox): void {
  const workspace = join(work, ".agents", "skills");
  const config = join(home, ".gemini", "config", "skills");
  const registered = join(home, "registered-skills");
  const cli = join(home, ".gemini", "antigravity-cli", "skills");
  const gemini = join(home, ".gemini", "skills");
  const agents = join(home, ".agents", "skills");
  writeSkill(workspace, "layered-one", "FROM_WORKSPACE_ONE_1173");
  writeSkill(workspace, "compact-handoff", "把当前对话压缩成交接文档");
  writeSkill(workspace, "grill-me", "CUSTOM_GRILL_1173 my own grilling");
  writeSkill(workspace, "manual-deploy", "手动部署到预发环境", { "disable-model-invocation": "true" });
  writeSkill(workspace, "hidden-helper", "HIDDEN_1173", { "disable-slash-command": "true" });
  writeSkill(config, "layered-one", "FROM_CONFIG_ONE_1173");
  writeSkill(config, "layered-two", "FROM_CONFIG_TWO_1173");
  writeSkill(registered, "registered-only", "FROM_REGISTERED_1173");
  writeSkill(registered, "layered-four", "FROM_REGISTERED_FOUR_1173");
  writeFileSync(join(home, ".gemini", "config", "skills.json"), JSON.stringify({ entries: [{ path: registered }] }), "utf8");
  writeSkill(cli, "layered-two", "FROM_CLI_TWO_1173");
  writeSkill(cli, "layered-three", "FROM_CLI_THREE_1173");
  writeSkill(cli, "cli-only", "FROM_CLI_1173");
  writeSkill(gemini, "gemini-only", "FROM_GEMINI_1173");
  writeSkill(agents, "layered-three", "FROM_AGENTS_THREE_1173");
  writeSkill(agents, "layered-four", "FROM_AGENTS_FOUR_1173");
  writeSkill(agents, "agents-only", "FROM_AGENTS_1173");
  writeSkill(agents, "notes-reader", `Reads the notes kept in ${home}/notes`);
}

beforeEach(() => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-1173-agy-skills-")));
  box = { root, home: join(root, "home"), work: join(root, "work", "proj") };
  mkdirSync(box.home, { recursive: true });
  mkdirSync(box.work, { recursive: true });
  vi.stubEnv("HOME", box.home);
  vi.stubEnv("USERPROFILE", box.home);
  layOutSkillFolders(box);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(box.root, { recursive: true, force: true });
});

function runHere(params: RemoteExecParams, home: string) {
  const [program = "", ...args] = params.argv;
  const res = spawnSync(program, args, {
    cwd: params.cwd ?? home,
    env: { ...process.env, HOME: home },
    input: params.inputBase64 === undefined ? undefined : Buffer.from(params.inputBase64, "base64"),
    timeout: params.timeoutSeconds * 1000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error !== undefined && "code" in res.error && res.error.code === "ENOENT") {
    throw new HerdrRpcError(-32000, `cannot start ${program}`, { kind: "spawn_failed" });
  }
  return fakeHcExecResult({ stdout: res.stdout, stderr: res.stderr, code: res.status, timedOut: res.signal === "SIGTERM" });
}

function fakeHerdr(home: string): HerdrClientPort {
  return {
    start: vi.fn(), listTerminals: vi.fn(), listMachines: vi.fn(), isConnected: () => true, close: () => Promise.resolve(),
    execOnMachine: (params) => Promise.resolve(runHere(params, home)),
  };
}

function agyRuntime(cwd: string): AgentRuntimeTarget {
  return {
    summary: {
      id: AGY_ID, terminalId: TerminalIdSchema.parse(AGY_ID), machineCode: LOCAL_MACHINE_CODE, machineLabel: null, projectId: PROJECT_ID,
      name: "agy-1173", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "agy", status: "idle", waitingKind: null,
      statusSince: "2026-12-22T10:00:00.000Z", activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "proj" },
    terminal: {
      address: "t7", name: "agy-1173", parent: null, labels: {}, argv: ["agy"], cwd, state: "live", created_ms: 1_700_000_000_000,
      title: "", turn: 1, reported: true, pid: 4242, status: { state: "idle", app: "agy" },
      foreground: { pid: 4242, name: "agy", argv: ["agy"], cwd },
    },
    hcAddress: "t7",
    machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true },
  };
}

function boardWith(runtime: AgentRuntimeTarget): BoardService {
  return {
    start: vi.fn(), stop: vi.fn(), listAgents: vi.fn(), markAgentRead: vi.fn(), subscribeEvents: vi.fn(), listMachineStates: vi.fn(),
    pollMachinesOnce: vi.fn(), pruneExpiredCrashesOnce: vi.fn(), getAgentRuntime: (id) => (id === runtime.summary.id ? runtime : null),
    getTerminalRuntime: vi.fn(), notifyConversationUpdated: vi.fn(), onAgentLifecycleChange: () => () => undefined,
    readTerminalScreen: vi.fn(), watchTerminalScreen: vi.fn(),
  };
}

function agySlashService(sandbox: Sandbox, probeClaude = vi.fn()): AgentSlashCommandsService {
  return createAgentSlashCommandsService({
    boardService: boardWith(agyRuntime(sandbox.work)), herdrClient: fakeHerdr(sandbox.home), logger: createNoopLogger(),
    probeTimeoutSeconds: 15, homeDir: sandbox.home, probeClaude,
  });
}

async function listAgy(sandbox: Sandbox, probeClaude = vi.fn()): Promise<ListAgentSlashCommandsOutput> {
  const res = await agySlashService(sandbox, probeClaude).listSlashCommands({ agentId: AGY_ID });
  if (!res.ok) throw new Error(`agy 斜杠命令清单应读得出来，实际报错：${JSON.stringify(res)}`);
  return res.output;
}

const named = (output: ListAgentSlashCommandsOutput, name: string): readonly SlashCommand[] =>
  output.commands.filter((command) => command.name === name);

describe("#1173 验收第 1 条：agy 会话的技能与命令清单", () => {
  it("agy 会话支持 / 清单：各层技能目录都读到，高优先级目录覆盖低优先级同名技能，且不起 Claude", async () => {
    const probeClaude = vi.fn();
    const output = await listAgy(box, probeClaude);
    expect(output.supported).toBe(true);
    expect(typeof output.fetchedAt).toBe("string");
    const names = output.commands.map((command) => command.name);
    for (const name of ["compact-handoff", "registered-only", "cli-only", "gemini-only", "agents-only", "notes-reader"]) {
      expect(names, `清单里应有 ${name}`).toContain(name);
    }
    const winners: readonly (readonly [string, string])[] = [
      ["layered-one", "FROM_WORKSPACE_ONE_1173"], ["layered-two", "FROM_CONFIG_TWO_1173"],
      ["layered-three", "FROM_CLI_THREE_1173"], ["layered-four", "FROM_REGISTERED_FOUR_1173"],
    ];
    for (const [name, marker] of winners) {
      const hits = named(output, name);
      expect(hits, `${name} 只列一条`).toHaveLength(1);
      expect(hits[0]?.description ?? "", `${name} 应取高优先级目录那份`).toContain(marker);
      expect(hits[0]?.builtin).toBe(false);
    }
    expect(new Set(names).size, `清单里不应有重名：${names.join(", ")}`).toBe(names.length);
    expect(probeClaude).not.toHaveBeenCalled();
  });

  it("保留 disable-model-invocation: true 的手动斜杠技能，滤掉 disable-slash-command: true 的技能", async () => {
    const output = await listAgy(box);
    expect(named(output, "manual-deploy")).toEqual([expect.objectContaining({ name: "manual-deploy", builtin: false })]);
    expect(named(output, "hidden-helper")).toEqual([]);
    expect(JSON.stringify(output)).not.toContain("HIDDEN_1173");
  });

  it("合入可在聊天框直接发话生效的内置命令（builtin: true），纯 TUI 弹窗命令一条都不出现", async () => {
    const output = await listAgy(box);
    for (const name of CHAT_BUILTINS) {
      expect(named(output, name), `内置命令 /${name} 应出现一次且标 builtin`).toEqual([expect.objectContaining({ name, builtin: true })]);
    }
    for (const name of TUI_ONLY) {
      expect(named(output, name), `纯 TUI 命令 /${name} 不应出现`).toEqual([]);
    }
  });

  it("自定义 grill-me 与生效的内置 grill-me 重名：只列生效的内置那一条", async () => {
    const output = await listAgy(box);
    const grill = named(output, "grill-me");
    expect(grill).toHaveLength(1);
    expect(grill[0]?.builtin).toBe(true);
    expect(JSON.stringify(output)).not.toContain("CUSTOM_GRILL_1173");
  });

  it("返回的清单里没有本机绝对路径，也没有技能正文", async () => {
    const output = await listAgy(box);
    expect(named(output, "notes-reader"), "简介里带家目录路径的技能照样列出").toHaveLength(1);
    const raw = JSON.stringify(output);
    for (const path of [box.root, box.home, box.work, realpathSync(tmpdir())]) {
      expect(raw, `清单里不应出现 ${path}`).not.toContain(path);
    }
    expect(raw).not.toContain("SKILL_BODY_1173");
  });
});

function sendHarness(runtime: AgentRuntimeTarget, slashService: AgentSlashCommandsService, home: string) {
  const sendToTerminal = vi.fn(() => Promise.resolve({ started: true, status: "working", turn: 2 }));
  const typeSlashCommand = vi.fn(() => Promise.resolve({ status: "idle", turn: 1 }));
  const herdrDispatch: HerdrDispatchPort = {
    sendToTerminal, typeSlashCommand, clearTypedSlashCommand: vi.fn(() => Promise.resolve({ status: "idle", turn: 1 })), runTerminal: vi.fn(),
  };
  const conversationService: ConversationService = {
    getConversation: vi.fn(), listSessions: vi.fn(), getOutput: vi.fn(), subscribeConversation: vi.fn(),
    capturePreSendWatermark: vi.fn().mockResolvedValue({ sessionId: null, byteOffset: 0, liveSessionVanished: false, remoteForegroundDead: false }),
    registerPendingOutboundMessage: vi.fn(), untrackOutboundMessage: vi.fn(), nudgeAfterSend: vi.fn(), trackOutboundMessage: vi.fn(), close: vi.fn(),
  };
  const herdrClient = fakeHerdr(home);
  const stagedImages = new StagedImageStore({ herdrClient, logger: createNoopLogger(), cleanupIntervalMs: 0, unusedTtlMs: 1_000, usedTtlMs: 2_000 });
  const ownerSend = createOwnerSendService({
    boardService: boardWith(runtime), conversationService, stagedImages, herdrClient, herdrDispatch,
    agentSlashCommandsService: slashService, logger: createNoopLogger(),
    inspectLocalProcess: () => Promise.resolve({ alive: true, comm: "agy", argv: ["agy"] }),
    now: () => new Date("2026-12-22T10:10:00.000Z"),
  });
  return { ownerSend, stagedImages, sendToTerminal, typeSlashCommand };
}

describe("#1173 验收第 3 条（发送一半）：agy 会话发斜杠命令走整句发送", () => {
  it("清单里认得的 /compact-handoff 和内置 /grill-me 都整句交给终端，不走 Claude 专用的逐键模拟", async () => {
    const h = sendHarness(agyRuntime(box.work), agySlashService(box), box.home);
    try {
      await h.ownerSend.sendMessage({ agentId: AGY_ID, expectedStatus: "idle", text: "/compact-handoff 收尾" });
      await h.ownerSend.sendMessage({ agentId: AGY_ID, expectedStatus: "idle", text: "/grill-me" });
      expect(h.typeSlashCommand).not.toHaveBeenCalled();
      expect(h.sendToTerminal).toHaveBeenNthCalledWith(1, expect.objectContaining({ terminal: "t7", text: "/compact-handoff 收尾" }));
      expect(h.sendToTerminal).toHaveBeenNthCalledWith(2, expect.objectContaining({ terminal: "t7", text: "/grill-me" }));
    } finally {
      h.stagedImages.close();
    }
  });
});
