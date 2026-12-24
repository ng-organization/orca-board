// 看板上的卡已经旧了的场面（验收夹具）：一个手动起的 Claude 停在一次调用上等人，后来这次在别处答掉、它又停在下一次上。
// 后台是真的；假终端、按键、对话记录沿用 board-observed-question-keys 那份共用夹具，这里只补「中途走到下一次」和「手机没刷新」。
//
// 跟工人的约定（只有这几条，记号叫什么、长什么样都不管）：
// - 记号可以做进题号里，也可以单独一栏。单独一栏时，列题给的和交答案收的用同一个名字，交的时候跟 questionId、answer 并排。
//   `answerAs` 照这条把卡上看到的带回去，跟看板一样，自己不认名字。
// - 旧卡交答案，接口回 4xx。具体是哪个码、哪句话不管，看板上写出来的字要让人看出「题 / 命令 / 卡换了」（见 CHANGED_NOTICE）。
import { appendFileSync, renameSync } from "node:fs";
import { API_PREFIX, AgentIdSchema, AnswerQuestionInputSchema, LOCAL_MACHINE_CODE, parseJson } from "@orca-board/contract";
import type { Page, Request, Route } from "playwright-core";
import { vi } from "vitest";
import { z } from "zod";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import { mintBoardPairingCode } from "../board-browser-test-fixture.ts";
import { claudeAskScreen, claudePermissionScreen, reportKeyPresses, type KeyPressReport } from "../board-observed-question-keys-screens-test-fixture.ts";
import type { FakeAiSpec, ObservedBoard, PromptOption, SelectScreen } from "../board-observed-question-keys-test-fixture.ts";
import { startOfflineProxy, type OfflineProxy } from "../board-offline-proxy-test-fixture.ts";
import { registerSeg5Question } from "../board-seg5-test-fixture.ts";
import { deviceApi } from "../device-revoke-test-fixture.ts";

/** 看板上说「题换了」的字样；现有的提示没有一句对得上。 */
export const CHANGED_NOTICE = /(?:题|命令|卡)[^，。]{0,12}(?:换|变)|(?:换|变)[^，。]{0,8}(?:题|命令|卡)/u;

/** Claude 的一次工具调用：记录里的编号和参数，加上它停下来等人时终端的画面、报给 herdr-core 的状态。 */
export interface ClaudeCall {
  readonly toolUseId: string;
  readonly tool: "Bash" | "AskUserQuestion";
  readonly input: Readonly<Record<string, unknown>>;
  readonly screen: SelectScreen;
  readonly status: HerdrStatus;
}

export function bashCall(toolUseId: string, command: string, description: string): ClaudeCall {
  return {
    toolUseId, tool: "Bash", input: { command, description }, screen: claudePermissionScreen({ command, description, offerAlways: false }),
    status: { state: "blocked", kind: "permission", app: "claude-code", msg: `approve Bash: ${command.replace(/\s+/gu, " ").trim()}` },
  };
}

export interface AskText {
  readonly intro: string;
  readonly header: string;
  readonly question: string;
  readonly options: readonly PromptOption[];
}

/** 一道单选题；状态文字照真 Claude 报的写法，记录里没有这道题时后台靠它从屏幕认卡。 */
export function askCall(toolUseId: string, text: AskText): ClaudeCall {
  const { header, question, options } = text;
  return {
    toolUseId, tool: "AskUserQuestion", input: { questions: [{ question, header, multiSelect: false, options }] }, screen: claudeAskScreen(text),
    status: { state: "blocked", kind: "question", app: "claude-code", msg: `answer: ${question} (${options.map((option) => option.label).join(" · ")})` },
  };
}

const FIRST_STOP_MS = Date.parse("2026-12-18T08:02:00.000Z");
const MINUTE_MS = 60_000;

function callRow(call: ClaudeCall, atMs: number): Record<string, unknown> {
  return {
    type: "assistant", timestamp: new Date(atMs).toISOString(),
    message: { content: [{ type: "tool_use", id: call.toolUseId, name: call.tool, input: call.input }] },
  };
}

function resultRow(call: ClaudeCall, atMs: number): Record<string, unknown> {
  return {
    type: "user", timestamp: new Date(atMs).toISOString(),
    message: { content: [{ type: "tool_result", tool_use_id: call.toolUseId, content: "done" }] },
  };
}

export interface ClaudeSetup {
  readonly address: string;
  readonly name: string;
  readonly pid: number;
  /** false：停下时这次调用还没写进对话记录，要等 `writeRecord`。 */
  readonly recorded?: boolean;
}

/** 一个手动起的 Claude，一开始就停在 `first` 上等人。 */
export class HandStartedClaude {
  readonly spec: FakeAiSpec;
  readonly agentId: string;
  private current: ClaudeCall;
  private stopMs = FIRST_STOP_MS;
  private recorded: boolean;
  /** 记录文件挪走以后的后缀；没挪过是空的。 */
  private movedAside = "";

  constructor(setup: ClaudeSetup, first: ClaudeCall) {
    const said = { type: "user", timestamp: "2026-12-18T08:01:00.000Z", message: { content: "Build what was merged today and release it if all is well." } };
    this.current = first;
    this.recorded = setup.recorded !== false;
    this.agentId = `m1:${setup.address}`;
    this.spec = {
      address: setup.address, name: setup.name, pid: setup.pid, screen: first.screen, statusMs: FIRST_STOP_MS,
      status: z.record(z.string(), z.string()).parse(first.status),
      conversation: this.recorded ? [said, callRow(first, FIRST_STOP_MS)] : [said],
    };
  }

  private write(board: ObservedBoard, rows: readonly Record<string, unknown>[]): void {
    appendFileSync(`${board.conversationFile(this.spec.address)}${this.movedAside}`, rows.map((row) => `${JSON.stringify(row)}\n`).join(""), "utf8");
  }

  private report(board: ObservedBoard, status: HerdrStatus): void {
    const { address } = this.spec;
    board.herdr.patchTerminal(address, { status, statusMs: this.stopMs });
    board.herdr.emitEvent({ type: "status", terminal: address, data: { status, reported: true, status_ms: this.stopMs } });
  }

  /** 眼下这次调用补写进对话记录（真 Claude 报「等你」以后，记录晚几十毫秒才写）。 */
  writeRecord(board: ObservedBoard): void {
    this.write(board, [callRow(this.current, this.stopMs)]);
    this.recorded = true;
  }

  /** 从现在起后台读不出这个 AI 的对话记录，它自己照样往下写；后台真的读不出了才返回。 */
  async loseRecord(board: ObservedBoard): Promise<void> {
    const file = board.conversationFile(this.spec.address);
    this.movedAside = ".aside";
    renameSync(file, `${file}${this.movedAside}`);
    const reply = await deviceApi(board.server, "GET", `/agents/${encodeURIComponent(this.agentId)}/conversation`, { token: board.boardToken });
    const { mode } = parseJson(reply.text, z.object({ mode: z.string() }));
    if (mode === "conversation") throw new Error("the backend can still read this conversation");
  }

  /** 等后台知道了眼下这次停下的时间（herdr-core 的状态是推过来的，晚一点点到）；只看 AI 列表，不拉题。 */
  async stopNoticed(board: ObservedBoard): Promise<void> {
    await this.statusNoticed(board, "waiting");
  }

  /** 等后台知道了它去干活、不再等人。后台一次只读一个屏幕：还没知道就拉题，会接着去读它，排在被卡住的那次后面。 */
  async workNoticed(board: ObservedBoard): Promise<void> {
    await this.statusNoticed(board, "working");
  }

  private async statusNoticed(board: ObservedBoard, status: "waiting" | "working"): Promise<void> {
    const since = new Date(this.stopMs).toISOString();
    await vi.waitFor(async () => {
      const reply = await deviceApi(board.server, "GET", "/agents", { token: board.boardToken });
      const { projects } = parseJson(reply.text, z.object({ projects: z.array(z.object({ agents: z.array(z.object({ id: z.string(), status: z.string(), statusSince: z.string() })) })) }));
      const row = projects.flatMap(({ agents }) => agents).find(({ id }) => id === this.agentId);
      if (row?.status !== status || row.statusSince !== since) throw new Error(`the backend has not noticed that this AI is ${status}: ${JSON.stringify(row)}`);
    }, { timeout: 3_000, interval: 20 });
  }

  /**
   * 眼下这次在终端里答掉了，跑完接着停在 `next` 上，两次都写进记录。
   * `silent`：中间没报「在忙」，herdr-core 记的停下时间也没变，只有对话记录看得出是新的一次。
   */
  moveOn(board: ObservedBoard, next: ClaudeCall, options: { readonly silent?: boolean } = {}): void {
    const answered = this.current;
    const answeredMs = this.stopMs + MINUTE_MS;
    if (!this.recorded) this.writeRecord(board);
    this.current = next;
    this.write(board, [resultRow(answered, answeredMs), callRow(next, answeredMs + MINUTE_MS)]);
    board.core.setScreen(this.spec.address, next.screen);
    if (options.silent === true) return;
    this.stopMs = answeredMs;
    this.report(board, { state: "working", app: "claude-code", msg: "Running" });
    this.stopMs = answeredMs + MINUTE_MS;
    this.report(board, next.status);
  }

  /** 眼下这次答掉了，接着干活，不再等人。 */
  backToWork(board: ObservedBoard): void {
    this.stopMs += MINUTE_MS;
    this.report(board, { state: "working", app: "claude-code", msg: "Running" });
  }

  /** 从 `mark`（`board.core.calls().length`）起，这个终端收到了什么。 */
  keysSince(board: ObservedBoard, mark: number): KeyPressReport {
    return reportKeyPresses(board.core.calls(), mark, this.spec);
  }
}

/** 接口列出来的一张卡，原样留着，看板拿到的就是它。 */
const CardSchema = z.looseObject({
  id: z.string(), agentId: z.string().nullable(), kind: z.string(), answerableOnBoard: z.boolean(),
  approval: z.looseObject({ command: z.string().nullable().optional(), inputPreview: z.string().nullable().optional() }).optional(),
});
export type ShownCard = z.infer<typeof CardSchema>;

export async function pullAllCards(board: ObservedBoard): Promise<readonly ShownCard[]> {
  const reply = await deviceApi(board.server, "GET", "/questions", { token: board.boardToken });
  if (reply.status !== 200) throw new Error(`listing questions failed with status ${String(reply.status)}: ${reply.text}`);
  return parseJson(reply.text, z.object({ questions: z.array(CardSchema) })).questions;
}

/** 看板拉一次全部的题，取这个 AI 那张。 */
export async function pullCard(board: ObservedBoard, agentId: string): Promise<ShownCard | null> {
  return (await pullAllCards(board)).find((card) => card.agentId === agentId) ?? null;
}

/** 反复拉题，直到这个 AI 的卡能点、并且是 `wanted` 要的那张。 */
export function pullUntil(board: ObservedBoard, agentId: string, wanted: (card: ShownCard) => boolean = () => true): Promise<ShownCard> {
  return vi.waitFor(async () => {
    const card = await pullCard(board, agentId);
    if (card === null || !card.answerableOnBoard || !wanted(card)) throw new Error(`the wanted card is not listed yet: ${JSON.stringify(card)}`);
    return card;
  }, { timeout: 3_000, interval: 20 });
}

export interface AnswerReply {
  readonly status: number;
  readonly text: string;
}

/** 人看着 `card` 交答案：卡上带的记号照约定原样带回。 */
export function answerAs(board: ObservedBoard, card: ShownCard, answer: unknown): Promise<AnswerReply> {
  const taken = new Set(Object.keys(AnswerQuestionInputSchema.shape));
  const carried = Object.entries(card).filter(([name]) => taken.has(name) && name !== "answer");
  return deviceApi(board.server, "POST", `/questions/${encodeURIComponent(card.id)}/answer`, {
    token: board.boardToken, body: { ...Object.fromEntries(carried), answer },
  });
}

export interface HeldRead {
  /** 后台正等着这次读屏。 */
  readonly waiting: () => boolean;
  readonly release: () => void;
}

/** 下一次读这个 AI 的屏幕先卡住，直到 `release`；之后的、读别人的都照常。 */
export function holdNextScreenRead(board: ObservedBoard, ais: readonly HandStartedClaude[], held: HandStartedClaude): HeldRead {
  const gate = Promise.withResolvers<undefined>();
  let waiting = false;
  board.herdr.setHandler("terminal.read", async (raw) => {
    const { terminal } = z.object({ terminal: z.string() }).parse(raw);
    const read = ais.find(({ spec }) => spec.address === terminal || spec.name === terminal || terminal.endsWith(`/${spec.address}`));
    if (read === undefined) throw new Error(`no such terminal: ${terminal}`);
    if (read === held && !waiting) {
      waiting = true;
      await gate.promise;
    }
    return { text: board.core.screenText(read.spec.address), complete: true, how: "screen", why: null };
  });
  return { waiting: () => waiting, release: () => { gate.resolve(undefined); } };
}

export interface HookQuestion {
  /** 钩子这时等到的结果（`POST /questions/{id}/wait`）。 */
  readonly outcome: () => Promise<unknown>;
}

/** 这个 AI 用钩子报上来一道题（`payload` 是登记题目的请求体）。 */
export async function reportByHook(board: ObservedBoard, agentId: string, payload: unknown): Promise<HookQuestion> {
  const boundAgentId = AgentIdSchema.parse(agentId);
  const { token } = board.server.authService.issueCredential(
    { kind: "standalone_agent", machineCode: LOCAL_MACHINE_CODE, agentId: boundAgentId }, 300, { origin: "restricted_hook", boundAgentId },
  );
  const questionId = await registerSeg5Question(board.server, token, payload);
  return {
    outcome: async () => {
      const reply = await deviceApi(board.server, "POST", `/questions/${encodeURIComponent(questionId)}/wait`, { token, body: { timeoutSeconds: 1 } });
      return parseJson(reply.text, z.unknown());
    },
  };
}

const isAnswerRequest = (request: Request): boolean => request.method() === "POST" && /\/questions\/[^/]+\/answer$/u.test(new URL(request.url()).pathname);

export interface QuestionListLink {
  /** 已经给了这块看板几次旧的题单。 */
  readonly oldListsServed: () => number;
}

/** 从现在起到人点下去为止，这块看板拉回来的还是眼下这份题单（它没刷新）；人一点，后面的拉题就是真的。 */
export async function keepOldList(page: Page, board: ObservedBoard): Promise<QuestionListLink> {
  const { text } = await deviceApi(board.server, "GET", "/questions", { token: board.boardToken });
  let served = 0;
  let pressed = false;
  page.on("request", (request) => { if (isAnswerRequest(request)) pressed = true; });
  await page.route((url) => url.pathname === `${API_PREFIX}/questions`, async (route) => {
    if (pressed) {
      await route.continue();
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: text });
    served += 1;
  });
  return { oldListsServed: () => served };
}

export interface CuttableNetwork extends Pick<OfflineProxy, "cutEvents" | "restoreEvents" | "heldEventRequests"> {
  /** 同一个后台，看板走的是中间那段能断的网。 */
  readonly server: ObservedBoard["server"];
}

/** 看板和后台之间隔一段能断、能接回来的网。 */
export async function withCuttableNetwork(board: ObservedBoard, run: (network: CuttableNetwork) => Promise<void>): Promise<void> {
  const proxy = await startOfflineProxy(board.server.baseUrl);
  try {
    // 后台一秒只让换一次登录码。换了地址的 `server` 不带测试的钟，先在原来那个上取一次码，把钟拨过这一秒。
    await mintBoardPairingCode(board.server);
    await run({ ...proxy, server: { ...board.server, baseUrl: proxy.baseUrl } });
  } finally {
    await proxy.close();
  }
}

export interface SlowQuestionList {
  /** 后台已经答了这块看板的拉题，答案还在路上。 */
  readonly answeredByBackend: () => boolean;
  /** 路上的答案到了，往后的拉题照常走；路上的都收完了才返回，免得页面关了还有拉题没人接。 */
  readonly deliver: () => Promise<void>;
}

/** 从现在起这块看板的拉题到得了后台，答案卡在路上，直到 `deliver`。 */
export async function slowDownList(page: Page): Promise<SlowQuestionList> {
  const arrival = Promise.withResolvers<undefined>();
  const onTheWay: Promise<void>[] = [];
  let answered = false;
  let delivered = false;
  const holdBack = async (route: Route): Promise<void> => {
    const response = await route.fetch();
    answered = true;
    await arrival.promise;
    await route.fulfill({ response });
  };
  await page.route((url) => url.pathname === `${API_PREFIX}/questions`, (route) => {
    if (delivered) return route.continue();
    const held = holdBack(route);
    onTheWay.push(held);
    return held;
  });
  return {
    answeredByBackend: () => answered,
    deliver: async () => {
      delivered = true;
      arrival.resolve(undefined);
      await Promise.all(onTheWay);
    },
  };
}
