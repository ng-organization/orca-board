import {
  ListQuestionsOutputSchema,
  Segment5BoardEventSchema,
  parseJson,
  type ListQuestionsOutput,
  type PendingQuestion,
  type Segment5BoardEvent,
  type SubscribeEventsInput,
} from "@orca-board/contract";
import { act } from "@testing-library/react";
import { vi, type MockInstance } from "vitest";
import { z } from "zod";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import { QueueStream } from "./board-conversation-test-fixture.ts";

export const XSS_COMMAND_PAYLOAD =
  `<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>rm -rf <b>tmp</b>`;

function makeSeg5LocalM2Project() {
  return {
    kind: "local" as const,
    id: "local:m2:3333333333333333",
    machineCode: "m2",
    name: "gpu-jobs",
    agents: [
      {
        id: "m2:t3", terminalId: "m2:t3", machineCode: "m2", machineLabel: "gpu-box",
        projectId: "local:m2:3333333333333333", name: "remote-worker", parentTerminalId: null,
        roleLabel: null, groupLabel: null, provider: "claude_code" as const, status: "waiting" as const,
        waitingKind: "login" as const, statusSince: "2026-12-07T10:06:00.000Z",
        activity: "Login required", turnSeq: 1,
      },
    ],
  };
}

export function makeSeg5BoardSnapshot(): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "snapshot",
    seq: 1,
    serverTime: "2026-12-07T10:10:00.000Z",
    reason: "initial",
    projects: [
      {
        kind: "remote_repo", id: "repo:1111111111111111", machineCode: null, name: "alpha-web",
        agents: [
          {
            id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
            projectId: "repo:1111111111111111", name: "claude-worker", parentTerminalId: null,
            roleLabel: null, groupLabel: null, provider: "claude_code", status: "waiting",
            waitingKind: "approval", statusSince: "2026-12-07T10:00:00.000Z", activity: "Run command", turnSeq: 1,
          },
        ],
      },
      {
        kind: "remote_repo", id: "repo:2222222222222222", machineCode: null, name: "beta-api",
        agents: [
          {
            id: "m1:t2", terminalId: "m1:t2", machineCode: "m1", machineLabel: null,
            projectId: "repo:2222222222222222", name: "agy-manual", parentTerminalId: null,
            roleLabel: null, groupLabel: null, provider: "agy", status: "waiting",
            waitingKind: "approval", statusSince: "2026-12-07T10:04:00.000Z", activity: "Manual prompt", turnSeq: 1,
          },
        ],
      },
      makeSeg5LocalM2Project(),
    ],
  });
}

function groupFixtureQuestions(questions: readonly PendingQuestion[]): ListQuestionsOutput {
  const sorted = [...questions].sort(
    (a, b) => Date.parse(a.askedAt) - Date.parse(b.askedAt),
  );
  const byProject = new Map<string, PendingQuestion[]>();
  for (const q of sorted) {
    const key = q.projectId ?? "__none__";
    const list = byProject.get(key);
    if (list !== undefined) list.push(q);
    else byProject.set(key, [q]);
  }
  const groups = [...byProject.values()].map((qs) => {
    const first = qs[0];
    if (first === undefined) throw new Error("empty group");
    return {
      projectId: first.projectId,
      projectName: first.projectName,
      oldestAskedAt: first.askedAt,
      questions: qs,
    };
  });
  return ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-07T10:10:00.000Z",
    totalCount: sorted.length,
    questions: sorted,
    groups,
  });
}

function makeAnswerableFixtureQuestions() {
  return [
    {
      id: "q:approval111111", questionNumber: 1, source: "hook", answerableOnBoard: true,
      kind: "approval", agentId: "m1:t1", agentName: "claude-worker", provider: "claude_code",
      machineCode: "m1", machineLabel: "workbox", projectId: "repo:1111111111111111",
      projectName: "alpha-web", isWorkerRole: true, askedAt: "2026-12-07T10:00:00.000Z",
      approval: {
        toolName: "Bash", summary: "Clean cache", command: XSS_COMMAND_PAYLOAD, inputPreview: null,
        suggestions: [{
          index: 0, label: "Bash(rm -rf tmp)", destination: "session",
          payload: { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "rm -rf tmp" }], behavior: "allow", destination: "session" },
        }],
      },
    },
    {
      id: "q:askuser222222", questionNumber: 2, source: "hook", answerableOnBoard: true,
      kind: "ask_user", agentId: "m1:t1", agentName: "claude-worker", provider: "claude_code",
      machineCode: "m1", machineLabel: "workbox", projectId: "repo:1111111111111111",
      projectName: "alpha-web", isWorkerRole: false, askedAt: "2026-12-07T10:02:00.000Z",
      askUser: {
        items: [
          {
            header: "Format", question: "Choose output format", multiSelect: false, allowFreeText: true,
            options: [{ label: "JSON", description: "Machine friendly", recommended: true }, { label: "Markdown", description: "Human readable" }],
          },
          {
            header: "Targets", question: "Choose platforms", multiSelect: true, allowFreeText: true,
            options: [{ label: "Linux" }, { label: "macOS" }],
          },
        ],
      },
    },
  ];
}

function makeReadOnlyFixtureQuestions() {
  return [
    {
      id: "q:obs_m1_t2", questionNumber: 3, source: "observed", answerableOnBoard: false,
      kind: "approval", agentId: "m1:t2", agentName: "agy-manual", provider: "agy",
      machineCode: "m1", machineLabel: null, projectId: "repo:2222222222222222",
      projectName: "beta-api", isWorkerRole: false, askedAt: "2026-12-07T10:04:00.000Z",
      approval: { toolName: "Bash", summary: "Manual approval needed", command: "git status", inputPreview: null, suggestions: [] },
      observedFallbackScreen: "\u001b[33mPrompt\u001b[0m: \u202eAllow?\u202c",
    },
    {
      id: "q:login_machine_m2", questionNumber: 4, source: "observed", answerableOnBoard: false,
      kind: "login", agentId: null, agentName: null, provider: null,
      machineCode: "m2", machineLabel: "gpu-box", projectId: null, projectName: null,
      isWorkerRole: false, askedAt: "2026-12-07T10:06:00.000Z",
      login: { scope: "machine", reason: "Session expired on remote" },
    },
  ];
}

export function makeDefaultSeg5Questions(): PendingQuestion[] {
  return ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-07T10:10:00.000Z",
    totalCount: 4,
    questions: [...makeAnswerableFixtureQuestions(), ...makeReadOnlyFixtureQuestions()],
    groups: [],
  }).questions.slice();
}

export interface FakeSeg5ServerState {
  questions: PendingQuestion[];
  listCalls: number;
  answerCalls: Array<{ readonly questionId: string; readonly body: unknown }>;
  nextAnswerError?: {
    readonly status: number;
    readonly code: string;
    readonly data: Record<string, unknown>;
  } | null;
  holdNextAnswer?: (() => Promise<void>) | null;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function createFakeSeg5Fetch(
  state: FakeSeg5ServerState,
): typeof globalThis.fetch {
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    if (path === "/api/questions" && req.method === "GET") {
      state.listCalls += 1;
      return jsonRes(groupFixtureQuestions(state.questions));
    }
    const answerMatch = /^\/api\/questions\/([^/]+)\/answer$/u.exec(path);
    if (answerMatch !== null && req.method === "POST") {
      const qid = answerMatch[1] ?? "";
      const body = parseJson(await req.text(), z.unknown());
      state.answerCalls.push({ questionId: qid, body });
      if (state.holdNextAnswer !== undefined && state.holdNextAnswer !== null) {
        const waitFn = state.holdNextAnswer;
        state.holdNextAnswer = null;
        await waitFn();
      }
      if (state.nextAnswerError !== undefined && state.nextAnswerError !== null) {
        const err = state.nextAnswerError;
        state.nextAnswerError = null;
        return jsonRes(
          { defined: true, status: err.status, code: err.code, message: err.code, data: err.data },
          err.status,
        );
      }
      state.questions = state.questions.filter((q) => q.id !== qid);
      return jsonRes({
        questionId: qid,
        serverTime: "2026-12-07T10:11:00.000Z",
        answer: {
          kind: "approval",
          decision: "allow",
          updatedPermissions: [],
          message: null,
          answeredAt: "2026-12-07T10:11:00.000Z",
        },
      });
    }
    if (path.startsWith("/api/agents/") && path.endsWith("/conversation")) {
      const agentId = path.slice("/api/agents/".length, -"/conversation".length);
      return jsonRes({
        agentId, serverTime: "2026-12-07T10:10:00.000Z", conversationSeq: 0,
        hasPreviousSessions: false, mode: "empty", sessionId: null,
        isCurrentSession: true, blocks: [], olderCursor: null, hasMoreOlder: false,
      });
    }
    return new Response("Not Found", { status: 404 });
  };
}

export interface RecordedSubscribeCall {
  readonly input: SubscribeEventsInput;
  readonly lastEventId: string | undefined;
}

export class ReconnectableBoardStream {
  public streams: Array<QueueStream<Segment5BoardEvent>> = [];
  public calls: RecordedSubscribeCall[] = [];
  public subscribeCount = 0;

  createAdapter(): EventStreamAdapter {
    return {
      subscribeEvents: (input, options) => {
        this.subscribeCount += 1;
        this.calls.push({ input, lastEventId: options.lastEventId });
        const stream = new QueueStream<Segment5BoardEvent>();
        this.streams.push(stream);
        return Promise.resolve(stream.toIterable(options.signal));
      },
    };
  }
}

/**
 * Matches `CARD_SWAP_POINTER_GUARD_MS` (500ms) in `apps/board/src/questions/dock-card-swap-guard.ts`
 * plus a 50ms margin so component-test clicks on a newly swapped-in dock card land past the guard window.
 */
const DOCK_CARD_SWAP_GUARD_ADVANCE_MS = 550;

const rawPerformanceNow = performance.now.bind(performance);
let performanceNowSpy: MockInstance<() => number> | null = null;
let eventTimeStampSpy: MockInstance<() => number> | null = null;
let monotonicOffsetMs = 0;

function readEventTimeStampGetter(): unknown {
  if (typeof Event === "undefined") {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(Event.prototype, "timeStamp");
  return descriptor === undefined ? undefined : Reflect.get(descriptor, "get");
}

function isEventTimeStampMocked(): boolean {
  return vi.isMockFunction(readEventTimeStampGetter());
}

async function flushTwoAnimationFrames(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          resolve();
        });
      });
    });
  });
}

/**
 * Waits for two animation frames so the swapped-in dock card has painted, then advances
 * `performance.now()` and `Event.prototype.timeStamp` together past the 500ms guard window.
 */
export async function advancePastDockCardSwapGuard(): Promise<void> {
  await flushTwoAnimationFrames();
  if (performanceNowSpy === null || !vi.isMockFunction(Reflect.get(performance, "now"))) {
    monotonicOffsetMs = 0;
    performanceNowSpy = vi.spyOn(performance, "now").mockImplementation(() => rawPerformanceNow() + monotonicOffsetMs);
  }
  if ((eventTimeStampSpy === null || !isEventTimeStampMocked()) && typeof Event !== "undefined") {
    const rawGetter = readEventTimeStampGetter();
    if (typeof rawGetter === "function") {
      eventTimeStampSpy = vi.spyOn(Event.prototype, "timeStamp", "get").mockImplementation(function (this: Event): number {
        const raw = Number(Reflect.apply(rawGetter, this, []));
        return Number.isFinite(raw) && raw > 0 ? raw + monotonicOffsetMs : raw;
      });
    }
  }
  monotonicOffsetMs += DOCK_CARD_SWAP_GUARD_ADVANCE_MS;
}

/** Restores `performance.now()` and `Event.prototype.timeStamp` after a component test that advanced the guard clock. */
export function resetDockCardSwapGuardClock(): void {
  eventTimeStampSpy?.mockRestore();
  eventTimeStampSpy = null;
  performanceNowSpy?.mockRestore();
  performanceNowSpy = null;
  monotonicOffsetMs = 0;
}
