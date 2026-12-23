// 夹具：真的 OwnerSendService + 真的 createHerdrDispatch + 假连接，看交办人在看板上打的字最后怎么交给 hc。
// 交办人那处怎么「明说」由实现定，这里不碰：只从 OwnerSendService 发，只看假连接收到什么。
import {
  AgentIdSchema, ImageAttachmentIdSchema, LOCAL_MACHINE_CODE, RemoteRepoProjectIdSchema, TerminalIdSchema,
  type ImageAttachmentId, type SlashCommand,
} from "@orca-board/contract";
import { createHerdrWire, type HerdrWire } from "../../adapters/herdr/herdr-wire-test-fixture.ts";
import type { HerdrClientPort } from "../../adapters/herdr-types.ts";
import { createNoopLogger } from "../../adapters/logger.ts";
import type { AgentRuntimeTarget, BoardService } from "../board-service.ts";
import type { ConversationService } from "../conversation-service.ts";
import { createOwnerSendService } from "../owner-send-service.ts";
import { StagedImageStore } from "../staged-image-store.ts";

const AGENT = AgentIdSchema.parse("m1:t1");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const COMMANDS: readonly SlashCommand[] = [
  { name: "compact", description: "compact", argumentHint: "<instructions>", aliases: [], builtin: true },
  { name: "clear", description: "clear", argumentHint: null, aliases: [], builtin: true },
];

type AgentState = "idle" | "working";

function unused(): never {
  throw new Error("the owner send path must not reach this port");
}

function runtimeIn(state: AgentState): AgentRuntimeTarget {
  const program = { name: "claude", pid: 100, argv: ["claude"], cwd: "/workspace/demo" };
  return {
    summary: {
      id: AGENT, terminalId: TerminalIdSchema.parse(AGENT), machineCode: LOCAL_MACHINE_CODE, machineLabel: "local", projectId: PROJECT_ID,
      name: "demo", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", status: state, waitingKind: null,
      statusSince: "2026-12-20T10:00:00.000Z", activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal: {
      address: "t1", name: "demo", parent: null, labels: {}, argv: ["claude"], state: "live", cwd: "/workspace/demo",
      created_ms: 1_700_000_000_000, title: "", turn: 1, reported: true, pid: 100, foreground: program, status: { state },
    },
    hcAddress: "t1",
    machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "local", machineConnected: true },
  };
}

function boardIn(state: AgentState): BoardService {
  return {
    start: unused, stop: unused, listAgents: unused, markAgentRead: unused, subscribeEvents: unused, listMachineStates: unused,
    pollMachinesOnce: unused, pruneExpiredCrashesOnce: unused, getTerminalRuntime: unused, notifyConversationUpdated: unused,
    readTerminalScreen: unused, watchTerminalScreen: unused,
    getAgentRuntime: (id) => (id === AGENT ? runtimeIn(state) : null),
    onAgentLifecycleChange: () => () => undefined,
  };
}

const CONVERSATION: ConversationService = {
  getConversation: unused, listSessions: unused, getOutput: unused, subscribeConversation: unused, trackOutboundMessage: unused, close: unused,
  capturePreSendWatermark: () => Promise.resolve({ sessionId: null, byteOffset: 0, liveSessionVanished: false, remoteForegroundDead: false }),
  registerPendingOutboundMessage: () => undefined, untrackOutboundMessage: () => undefined, nudgeAfterSend: () => undefined,
};

const CLIENT: HerdrClientPort = {
  start: unused, listMachines: unused, listTerminals: unused, execOnMachine: unused, isConnected: () => true, close: () => Promise.resolve(),
};

class PresetImages extends StagedImageStore {
  private readonly paths: ReadonlyMap<ImageAttachmentId, string>;

  constructor(paths: readonly string[]) {
    super({ herdrClient: CLIENT, logger: createNoopLogger(), cleanupIntervalMs: 0 });
    this.paths = new Map(paths.map((path, i) => [ImageAttachmentIdSchema.parse(`img:${String(i).padStart(24, "0")}`), path]));
  }

  ids(): readonly ImageAttachmentId[] {
    return [...this.paths.keys()];
  }

  override resolveForSend(): ReturnType<StagedImageStore["resolveForSend"]> {
    return {
      ok: true,
      records: [...this.paths].map(([imageId, remotePath]) => ({
        imageId, agentId: AGENT, machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, remotePath, mimeType: "image/png" as const,
        sizeBytes: 10, uploadedAtMs: 0, expiresAtMs: 1_000, usedAtMs: null,
      })),
    };
  }
}

/** 交办人在看板上发一条，返回假连接收到的全部调用。发送失败直接报错。 */
export async function sendAsOwner(
  text: string, options: { readonly state?: AgentState; readonly imagePaths?: readonly string[] } = {},
): Promise<HerdrWire> {
  const state = options.state ?? "idle";
  const wire = createHerdrWire();
  const stagedImages = new PresetImages(options.imagePaths ?? []);
  try {
    const service = createOwnerSendService({
      boardService: boardIn(state), conversationService: CONVERSATION, stagedImages, herdrClient: CLIENT, herdrDispatch: wire.dispatch,
      agentSlashCommandsService: {
        listSlashCommands: () => Promise.resolve({ ok: true, output: { supported: true, commands: [...COMMANDS], fetchedAt: "2026-12-20T10:00:00.000Z" } }),
      },
      logger: createNoopLogger(), inspectLocalProcess: () => Promise.resolve({ alive: true, comm: "claude", argv: ["claude"] }),
    });
    const imageIds = stagedImages.ids();
    const res = await service.sendMessage({ agentId: AGENT, expectedStatus: state, text, ...(imageIds.length > 0 ? { imageIds: [...imageIds] } : {}) });
    if (!res.ok) throw new Error(`owner send failed: ${JSON.stringify(res)}`);
    return wire;
  } finally {
    stagedImages.close();
  }
}
