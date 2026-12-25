import {
  AgentIdSchema,
  ImageAttachmentIdSchema,
  LOCAL_MACHINE_CODE,
  MAX_IMAGE_UPLOAD_BYTES,
  MachineCodeSchema,
  RemoteRepoProjectIdSchema,
  TerminalIdSchema,
  type AgentSummary,
  type MachineCode,
} from "@orca-board/contract";
import { expect, it, vi } from "vitest";
import { HerdrRpcError } from "../adapters/herdr-connection.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrSendParams, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createAgentActionService } from "./agent-action-service.ts";
import type { AgentRuntimeTarget, BoardService } from "./board-service.ts";
import type { ConversationService } from "./conversation-service.ts";
import { createOwnerSendService } from "./owner-send-service.ts";
import { StagedImageStore } from "./staged-image-store.ts";

const AGENT_1 = AgentIdSchema.parse("m1:t1");
const AGENT_2 = AgentIdSchema.parse("m1:t2");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");

function makeRuntime(params?: {
  readonly agentId?: typeof AGENT_1;
  readonly machineCode?: MachineCode;
  readonly status?: AgentSummary["status"];
  readonly waitingKind?: AgentSummary["waitingKind"];
  readonly terminal?: Partial<HerdrTerminal> | null;
}): AgentRuntimeTarget {
  const agentId = params?.agentId ?? AGENT_1;
  const machineCode: MachineCode = params?.machineCode ?? LOCAL_MACHINE_CODE;
  const isLocal = machineCode === LOCAL_MACHINE_CODE;
  const baseTerminal: HerdrTerminal = {
    address: agentId.split(":")[1] ?? "t1",
    name: "worker",
    parent: null,
    labels: {},
    argv: ["claude"],
    state: "live",
    cwd: "/workspace/demo",
    created_ms: 1700000000000,
    title: "",
    turn: 1,
    reported: true,
    pid: process.pid,
    foreground: { name: "claude", pid: process.pid, argv: ["claude"], cwd: "/workspace/demo" },
    status: { state: "idle" },
    ...(params?.terminal ?? {}),
  };
  const status = params?.status ?? "idle";
  const baseSummary = {
    id: agentId,
    terminalId: TerminalIdSchema.parse(agentId),
    machineCode,
    machineLabel: isLocal ? "local" : "box-b",
    projectId: PROJECT_ID,
    name: "worker",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code" as const,
    statusSince: "2026-12-06T10:00:00.000Z",
    activity: null,
    turnSeq: 1,
  };
  const summary: AgentSummary =
    status === "waiting"
      ? { ...baseSummary, status: "waiting", waitingKind: params?.waitingKind ?? "approval" }
      : { ...baseSummary, status, waitingKind: null };
  return {
    summary,
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" },
    terminal: params?.terminal === null ? null : baseTerminal,
    hcAddress: "t1",
    machineInfo: {
      machineCode,
      hcMachineName: isLocal ? null : "box-b",
      machineLabel: isLocal ? "board-host" : "box-b",
      machineConnected: true,
    },
  };
}

function makeActionHarness(params?: {
  readonly runtimes?: ReadonlyMap<string, AgentRuntimeTarget>;
  readonly sendToTerminal?: HerdrDispatchPort["sendToTerminal"];
  readonly interruptTerminal?: HerdrClientPort["interruptTerminal"];
  readonly removeLocalFile?: (filePath: string) => Promise<void>;
  readonly now?: () => Date;
}) {
  const runtimes = params?.runtimes ?? new Map([[AGENT_1, makeRuntime()]]);
  const sentCalls: HerdrSendParams[] = [];
  const sendMock = vi.fn((p: HerdrSendParams) => {
    sentCalls.push(p);
    return params?.sendToTerminal !== undefined
      ? params.sendToTerminal(p)
      : Promise.resolve({ started: true, status: "working", turn: 2 });
  });
  const putMock = vi.fn(({ name }: { readonly name: string }) =>
    Promise.resolve({ path: `/tmp/staged/${name}`, bytes: 4 }),
  );
  const interruptMock = vi.fn(
    params?.interruptTerminal ?? (() => Promise.resolve({ outcome: "stopped", key: "ctrl-c" })),
  );
  const execMock = vi.fn(() => Promise.resolve(fakeHcExecResult({ ms: 5 })));
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(), readTerminalScreen: vi.fn(),
    putTerminalFile: putMock, interruptTerminal: interruptMock,
    execOnMachine: execMock, isConnected: () => true, close: vi.fn(),
  };
  const herdrDispatch: HerdrDispatchPort = { sendToTerminal: sendMock, runTerminal: vi.fn() };
  const boardService: BoardService = {
    start: vi.fn(), stop: vi.fn(), listAgents: vi.fn(), markAgentRead: vi.fn(),
    subscribeEvents: vi.fn(), listMachineStates: vi.fn(), pollMachinesOnce: vi.fn(),
    pruneExpiredCrashesOnce: vi.fn(), getAgentRuntime: (id) => runtimes.get(id) ?? null,
    getTerminalRuntime: vi.fn(), notifyConversationUpdated: vi.fn(),
    onAgentLifecycleChange: () => () => undefined, readTerminalScreen: vi.fn(), watchTerminalScreen: vi.fn(),
  };
  const conversationService: ConversationService = {
    getConversation: vi.fn(), listSessions: vi.fn(), getOutput: vi.fn(), subscribeConversation: vi.fn(),
    capturePreSendWatermark: vi.fn().mockResolvedValue({ sessionId: null, byteOffset: 0, liveSessionVanished: false, remoteForegroundDead: false }),
    registerPendingOutboundMessage: vi.fn(), untrackOutboundMessage: vi.fn(),
    nudgeAfterSend: vi.fn(), trackOutboundMessage: vi.fn(), close: vi.fn(),
  };
  const logger = createNoopLogger();
  const nowOpt = params?.now !== undefined ? { now: params.now } : {};
  const stagedImages = new StagedImageStore({
    herdrClient, logger, cleanupIntervalMs: 0, unusedTtlMs: 1000, usedTtlMs: 2000,
    ...(params?.removeLocalFile !== undefined ? { removeLocalFile: params.removeLocalFile } : {}), ...nowOpt,
  });
  const service = createAgentActionService({ boardService, herdrClient, logger, stagedImages, ...nowOpt });
  const ownerSend = createOwnerSendService({ boardService, conversationService, stagedImages, herdrClient, herdrDispatch, logger, ...nowOpt });
  return { service, ownerSend, sendMock, sentCalls, execMock };
}

it("blocks sendMessage on waiting, crashed-to-shell, unreported, and expectedStatus mismatch without calling terminal.send", async () => {
  const cases: readonly { readonly rt: AgentRuntimeTarget; readonly expectedStatus: "working" | "new_reply" | "idle" }[] = [
    { rt: makeRuntime({ status: "waiting", waitingKind: "approval", terminal: { status: { state: "blocked", msg: "Approve?" } } }), expectedStatus: "idle" },
    { rt: makeRuntime({ status: "waiting", waitingKind: "answer", terminal: { status: { state: "blocked", msg: "Pick?" } } }), expectedStatus: "idle" },
    { rt: makeRuntime({ status: "waiting", waitingKind: "login", terminal: { status: { state: "blocked", msg: "Login" } } }), expectedStatus: "idle" },
    { rt: makeRuntime({ status: "idle", terminal: { foreground: { name: "bash", pid: 200, argv: ["bash"], cwd: "/workspace/demo" }, status: null } }), expectedStatus: "idle" },
    { rt: makeRuntime({ status: "error", terminal: null }), expectedStatus: "idle" },
    { rt: makeRuntime({ status: "unreported", terminal: { status: null } }), expectedStatus: "idle" },
    { rt: makeRuntime({ status: "working", terminal: { status: { state: "working" } } }), expectedStatus: "idle" },
  ];

  for (const item of cases) {
    const h = makeActionHarness({ runtimes: new Map([[AGENT_1, item.rt]]) });
    const res = await h.ownerSend.sendMessage({
      agentId: AGENT_1,
      expectedStatus: item.expectedStatus,
      text: "hello",
    });
    expect(res).toMatchObject({ ok: false, code: "AGENT_STATUS_NOT_SENDABLE" });
    expect(h.sendMock).not.toHaveBeenCalled();
    h.service.close();
  }
});

it("sends with proper ifStatus (never force), maps unavailable to retryable 503, and handles queued", async () => {
  const rts = new Map([
    [AGENT_1, makeRuntime({ status: "working", terminal: { status: { state: "working" } } })],
  ]);
  let attempt = 0;
  const h = makeActionHarness({
    runtimes: rts,
    sendToTerminal: () => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new HerdrRpcError(-32000, "screen settling", { kind: "unavailable" }));
      return Promise.resolve({ started: attempt >= 3, status: "working", turn: 2 });
    },
  });

  const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
  const up = await h.service.uploadImage({ agentId: AGENT_1, file: pngFile });
  if (!up.ok) throw new Error("upload failed");

  expect(await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "working", text: "check", imageIds: [up.output.imageId] })).toEqual({
    ok: false, code: "TERMINAL_NOT_READY", agentId: AGENT_1, retryAfterMs: 1000,
  });

  expect(await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "working", text: "check", imageIds: [up.output.imageId] })).toMatchObject({
    ok: true, output: { deliveryState: "queued" },
  });
  expect(h.sentCalls[1]?.ifStatus).toBe("working");
  expect(h.sentCalls[1]?.text).toMatch(/^check\n\n\/tmp\/staged\/orca-[0-9a-f]+\.png$/u);

  rts.set(AGENT_1, makeRuntime({ status: "new_reply", terminal: { status: { state: "done" } } }));
  expect(await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "new_reply", text: "next" })).toMatchObject({
    ok: true, output: { deliveryState: "delivered" },
  });
  const lastCall = h.sentCalls[h.sentCalls.length - 1];
  expect(lastCall?.ifStatus).toBeUndefined();
  expect(lastCall).not.toHaveProperty("force");
  h.service.close();
});

it("enforces image upload size/MIME/agent-binding and cleans up expired local and remote images", async () => {
  let nowMs = Date.parse("2026-12-06T10:00:00.000Z");
  const removedLocal: string[] = [];
  const rts = new Map([
    [AGENT_1, makeRuntime({ agentId: AGENT_1 })],
    [AGENT_2, makeRuntime({ agentId: AGENT_2, machineCode: MachineCodeSchema.parse("m2") })],
  ]);
  const h = makeActionHarness({
    runtimes: rts,
    removeLocalFile: (p) => {
      removedLocal.push(p);
      return Promise.resolve();
    },
    now: () => new Date(nowMs),
  });

  const tooBig = new File([new Uint8Array(MAX_IMAGE_UPLOAD_BYTES + 1)], "huge.png", { type: "image/png" });
  expect(await h.service.uploadImage({ agentId: AGENT_1, file: tooBig })).toEqual({
    ok: false, code: "IMAGE_TOO_LARGE", maxBytes: MAX_IMAGE_UPLOAD_BYTES,
  });
  const badMime = new File([new Uint8Array([1, 2])], "doc.pdf", { type: "application/pdf" });
  expect(await h.service.uploadImage({ agentId: AGENT_1, file: badMime })).toEqual({
    ok: false, code: "UNSUPPORTED_IMAGE_TYPE", mimeType: "application/pdf",
  });

  const up1 = await h.service.uploadImage({ agentId: AGENT_1, file: new File([new Uint8Array([1])], "a.png", { type: "image/png" }) });
  const up2 = await h.service.uploadImage({ agentId: AGENT_2, file: new File([new Uint8Array([2])], "b.png", { type: "image/png" }) });
  if (!up1.ok || !up2.ok) throw new Error("expected uploads");

  expect(await h.ownerSend.sendMessage({ agentId: AGENT_2, expectedStatus: "idle", text: "steal", imageIds: [up1.output.imageId] })).toEqual({
    ok: false, code: "IMAGE_ATTACHMENT_NOT_FOUND", imageId: up1.output.imageId,
  });
  expect(await h.ownerSend.sendMessage({ agentId: AGENT_1, expectedStatus: "idle", text: "missing", imageIds: [ImageAttachmentIdSchema.parse("img:missing01")] })).toMatchObject({
    ok: false, code: "IMAGE_ATTACHMENT_NOT_FOUND",
  });

  nowMs += 5000;
  expect(await h.service.cleanupExpiredImagesOnce()).toBe(2);
  expect(removedLocal).toHaveLength(1);
  expect(removedLocal[0]).toMatch(/^\/tmp\/staged\/orca-[0-9a-f]+\.png$/u);
  expect(h.execMock).toHaveBeenCalledWith(
    expect.objectContaining({
      machineName: "box-b",
      argv: ["rm", "-f", "--", expect.stringMatching(/^\/tmp\/staged\/orca-[0-9a-f]+\.png$/u)],
    }),
  );
  h.service.close();
});

it("终端已停在提示符、只是后台命令还在跑（看板算处理中）时点停止：没有可停的一轮，不按停止键、不回已打断", async () => {
  const interruptTerminal = vi.fn(() => Promise.resolve({ outcome: "stopped", key: "esc" }));
  const h = makeActionHarness({
    runtimes: new Map([[AGENT_1, makeRuntime({
      status: "working",
      terminal: {
        status: { state: "done", app: "claude-code" },
        records: { bg1: { state: "working", app: "claude-code", title: "pnpm test" } },
      },
    })]]),
    interruptTerminal,
  });

  expect(await h.service.interruptAgent({ agentId: AGENT_1, confirmed: true })).toMatchObject({
    ok: true, output: { agentId: AGENT_1, outcome: "already_idle" },
  });
  expect(interruptTerminal).not.toHaveBeenCalled();
  h.service.close();
});

it("handles interruptAgent for working (interrupted/timed_out), idle (already_idle), and crashed", async () => {
  const rts = new Map([[AGENT_1, makeRuntime({ status: "working", terminal: { status: { state: "working" } } })]]);
  let outcome = "stopped";
  const h = makeActionHarness({
    runtimes: rts,
    interruptTerminal: () => Promise.resolve({ outcome, key: "ctrl-c" }),
  });

  expect(await h.service.interruptAgent({ agentId: AGENT_1, confirmed: true })).toMatchObject({
    ok: true, output: { agentId: AGENT_1, outcome: "interrupted" },
  });
  outcome = "still_working";
  expect(await h.service.interruptAgent({ agentId: AGENT_1, confirmed: true })).toMatchObject({
    ok: true, output: { agentId: AGENT_1, outcome: "timed_out" },
  });
  rts.set(AGENT_1, makeRuntime({ status: "idle" }));
  expect(await h.service.interruptAgent({ agentId: AGENT_1, confirmed: true })).toMatchObject({
    ok: true, output: { agentId: AGENT_1, outcome: "already_idle" },
  });
  rts.set(AGENT_1, makeRuntime({ status: "error", terminal: null }));
  expect(await h.service.interruptAgent({ agentId: AGENT_1, confirmed: true })).toEqual({
    ok: false, code: "AGENT_NOT_RUNNING", agentId: AGENT_1, currentStatus: "error",
  });
  h.service.close();
});
