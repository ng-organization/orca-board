// #756 验收测试（预写）。Review #4 偶发红的根因：测试用 writeFileSync（open O_TRUNC → write）模拟「agent 追加一行」，
// 后台跟读切回 s-old 后的 stat 落在「已截断、未写入」的窗口里，看到文件变短，正确判为文件轮换，多出一条 reset。
// 一、确定性时序回归：把切回 s-old 后跟读的第一次 stat 卡在「写入方已 open、还没 write」的窗口里再放行。
//     真追加（open "a" + appendFileSync）在这个窗口里看到的仍是旧内容，不发 file_rotated，msgA 不误判、msgB 标为 read；
//     截断重写在同一窗口仍判为轮换——正常轮换检测保留，不许为了让测试过去去改它。
// 二、根因守卫：4 个活跃跟读测试文件里，订阅期间（subscribeConversation 之后，或写在订阅后才会跑的回调里）
//     不得再用 writeFileSync / writeFile 截断重写会话文件来模拟追加，须用 appendFileSync；
//     紧跟着断言 file_rotated 的那处是有意测轮换，放行。只读源码文本，不起进程、不编译。
import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentIdSchema, ConversationSessionIdSchema, LOCAL_MACHINE_CODE, OutboundMessageIdSchema, RemoteRepoProjectIdSchema, TerminalIdSchema,
  type ConversationEvent, type OutboundMessageId,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { LocatedSession } from "../adapters/conversation-types.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createLocalFileSliceReader } from "../adapters/local-file-slice-reader.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { PerMachineSerialQueue, RemoteMachineExecError } from "../adapters/remote-file-slice-reader.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import type { AgentLifecycleListener, AgentRuntimeTarget, BoardService } from "./board-service.ts";
import { createConversationService } from "./conversation-service.ts";

const AGENT_1 = AgentIdSchema.parse("m1:t1");
const PROJECT_ID = RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567");
const S1 = ConversationSessionIdSchema.parse("s1");
const S_OLD = ConversationSessionIdSchema.parse("s-old");
const MSG_A = OutboundMessageIdSchema.parse("msg:statfail01");
const MSG_B = OutboundMessageIdSchema.parse("msg:withimg001");
const HIST_LINE = `${JSON.stringify({ type: "user", message: { content: "continue" } })}\n`;
const PLAIN_LINE = `${JSON.stringify({ type: "user", message: { content: "check" } })}\n`;
const IMG_LINE = `${JSON.stringify({ type: "user", message: { content: "check\n\n/tmp/staged/pic.png" } })}\n`;
const createdDirs: string[] = [];

afterEach(() => {
  for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRuntime(): AgentRuntimeTarget {
  const terminal: HerdrTerminal = {
    address: "t1", name: "worker", parent: null, labels: {}, argv: ["bash"], state: "live", cwd: "/workspace/demo",
    created_ms: 1700000000000, title: "", turn: 1, reported: true, pid: 100,
    foreground: { name: "claude", pid: process.pid, argv: ["claude"], cwd: "/workspace/demo" }, status: { state: "idle" },
  };
  return {
    summary: {
      id: AGENT_1, terminalId: TerminalIdSchema.parse(AGENT_1), machineCode: LOCAL_MACHINE_CODE, machineLabel: "local",
      projectId: PROJECT_ID, name: "worker", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
      status: "idle", waitingKind: null, statusSince: "2026-12-06T10:00:00.000Z", activity: null, turnSeq: 1,
    },
    project: { kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "demo" }, terminal, hcAddress: "t1",
    machineInfo: { machineCode: LOCAL_MACHINE_CODE, hcMachineName: null, machineLabel: "board-host", machineConnected: true },
  };
}

interface HeldStat { readonly release: () => void; readonly observedSize: Promise<number>; }

function makeHarness(f1: string) {
  const runtime = makeRuntime();
  const listeners = new Set<AgentLifecycleListener>();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const base = createLocalFileSliceReader();
  let failStat = false;
  let held: { readonly file: string; readonly gate: Promise<undefined>; readonly report: (size: number) => void } | null = null;
  let active: LocatedSession = { provider: "claude_code", sessionId: S1, filePath: f1, fullFilePath: null, fileExists: true };
  const herdrClient: HerdrClientPort = {
    start: vi.fn(), listMachines: vi.fn(), listTerminals: vi.fn(), execOnMachine: vi.fn(), isConnected: () => true, close: vi.fn(),
  };
  const boardService: BoardService = {
    start: vi.fn(), stop: vi.fn(), listAgents: vi.fn(), markAgentRead: vi.fn(), subscribeEvents: vi.fn(), listMachineStates: vi.fn(),
    pollMachinesOnce: vi.fn(), pruneExpiredCrashesOnce: vi.fn(), getAgentRuntime: (id) => (id === AGENT_1 ? runtime : null),
    getTerminalRuntime: vi.fn(), notifyConversationUpdated: vi.fn(),
    onAgentLifecycleChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    readTerminalScreen: vi.fn(), watchTerminalScreen: vi.fn(),
  };
  const service = createConversationService({
    boardService, herdrClient, store, sessionLocator: { locate: () => Promise.resolve({ kind: "located", session: active }) },
    logger: createNoopLogger(), remoteQueue: new PerMachineSerialQueue(), remoteExecTimeoutSeconds: 5,
    localFileReader: {
      statFile: async (p) => {
        if (failStat) throw new RemoteMachineExecError(LOCAL_MACHINE_CODE, "timeout");
        const hold = held;
        if (hold === null || hold.file !== p) return base.statFile(p);
        held = null;
        await hold.gate;
        const res = await base.statFile(p);
        hold.report(res.sizeBytes);
        return res;
      },
      readRange: (p, o, m) => base.readRange(p, o, m),
      readTail: (p, m) => base.readTail(p, m),
    },
    homeDir: "/home/dev", now: () => new Date("2026-12-06T10:10:00.000Z"),
  });
  return {
    store, service,
    setFailStat: (value: boolean): void => { failStat = value; },
    setActive: (session: LocatedSession): void => { active = session; },
    emit: (turnSeq: number): void => { for (const fn of listeners) fn({ kind: "updated", agentId: AGENT_1, status: "working", turnSeq }); },
    holdNextStat: (file: string): HeldStat => {
      const gate = Promise.withResolvers<undefined>();
      const size = Promise.withResolvers<number>();
      held = { file, gate: gate.promise, report: size.resolve };
      return { release: () => { gate.resolve(undefined); }, observedSize: size.promise };
    },
  };
}

async function nextEvent(iter: AsyncIterator<ConversationEvent>): Promise<ConversationEvent> {
  const n = await iter.next();
  if (n.done === true) throw new Error("conversation stream ended early");
  return n.value;
}

const isDeliveryOf = (id: OutboundMessageId) => (e: ConversationEvent): boolean =>
  e.kind === "conversation_delivery_updated" && e.messageId === id;

interface Review4Run {
  readonly early: readonly ConversationEvent[];
  readonly statSize: number;
  readonly late: readonly ConversationEvent[];
}

// 照 segment3-review-regressions.test.ts 的 Review #4 走：msgA 的水位因 stat 失败缺失，msgB 带图；
// 先在 s1 上出现不带图的纯文本 check，再切回已知的旧会话 s-old，最后在 s-old 上写入带图的 check。
async function runReview4WithHeldStat(mode: "append" | "truncate_rewrite", lateCount: number): Promise<Review4Run> {
  const dir = mkdtempSync(join(tmpdir(), "orca-756-"));
  createdDirs.push(dir);
  const f1 = join(dir, "s1.jsonl");
  const fOld = join(dir, "s-old.jsonl");
  writeFileSync(f1, HIST_LINE, "utf8");
  writeFileSync(fOld, HIST_LINE, "utf8");
  const h = makeHarness(f1);
  h.store.upsertConversationSession({ agentId: AGENT_1, sessionId: S_OLD, provider: "claude_code", filePath: fOld, nowIso: "2026-12-06T09:00:00.000Z", markCurrent: false });
  h.setFailStat(true);
  const wmFail = await h.service.capturePreSendWatermark(AGENT_1);
  h.setFailStat(false);
  h.service.trackOutboundMessage({ agentId: AGENT_1, messageId: MSG_A, text: "continue", stagedImagePaths: [], preSendSessionId: wmFail.sessionId, preSendByteOffset: wmFail.byteOffset });
  const wmB = await h.service.capturePreSendWatermark(AGENT_1);
  h.service.trackOutboundMessage({ agentId: AGENT_1, messageId: MSG_B, text: "check", stagedImagePaths: ["/tmp/staged/pic.png"], preSendSessionId: wmB.sessionId, preSendByteOffset: wmB.byteOffset });
  const ac = new AbortController();
  const sub = h.service.subscribeConversation(AGENT_1, undefined, ac.signal);
  if (!sub.ok) throw new Error("subscribe failed");
  const iter = sub.stream[Symbol.asyncIterator]();
  appendFileSync(f1, PLAIN_LINE, "utf8");
  h.emit(2);
  const early = [await nextEvent(iter)];
  h.setActive({ provider: "claude_code", sessionId: S_OLD, filePath: fOld, fullFilePath: null, fileExists: true });
  const held = h.holdNextStat(fOld);
  h.emit(3);
  early.push(await nextEvent(iter));
  // appendFileSync / writeFileSync 的第一步系统调用就是 open："a" 不动旧内容，"w" 即 O_TRUNC 先截断。
  // 跟读的 stat 在 open 之后、write 之前放行，正是 CI 上那个窗口。
  const fd = openSync(fOld, mode === "append" ? "a" : "w");
  held.release();
  const statSize = await held.observedSize;
  if (mode === "append") appendFileSync(fd, IMG_LINE, "utf8");
  else writeFileSync(fd, `${HIST_LINE}${IMG_LINE}`, "utf8");
  closeSync(fd);
  h.emit(4);
  const late: ConversationEvent[] = [];
  for (let i = 0; i < lateCount; i += 1) late.push(await nextEvent(iter));
  ac.abort(); await iter.return(); h.service.close(); h.store.close();
  return { early, statSize, late };
}

it("真追加：切回 s-old 后跟读的 stat 卡在「已 open、未写入」窗口里也不判轮换，msgA 不误判、msgB 标为 read", async () => {
  const run = await runReview4WithHeldStat("append", 2);
  // 纯文本 check 不把带图的 msgB 标已读：s1 上只出 blocks_appended，紧接着就是切会话
  expect(run.early.map((e) => e.kind)).toEqual(["conversation_blocks_appended", "conversation_session_switched"]);
  expect(run.statSize).toBe(Buffer.byteLength(HIST_LINE));
  expect(run.late.map((e) => e.kind)).toEqual(["conversation_blocks_appended", "conversation_delivery_updated"]);
  expect(run.late.filter(isDeliveryOf(MSG_A))).toEqual([]);
  expect(run.late.filter(isDeliveryOf(MSG_B))).toEqual([expect.objectContaining({ deliveryState: "read" })]);
});

it("截断重写落在同一窗口：仍判为文件轮换（正常轮换检测保留），整文件重读后 msgA 不误判、msgB 标为 read", async () => {
  const run = await runReview4WithHeldStat("truncate_rewrite", 3);
  expect(run.statSize).toBe(0);
  expect(run.late[0]).toMatchObject({ kind: "conversation_reset", reason: "file_rotated" });
  expect(run.late.filter(isDeliveryOf(MSG_A))).toEqual([]);
  expect(run.late.filter(isDeliveryOf(MSG_B))).toEqual([expect.objectContaining({ deliveryState: "read" })]);
});

// ---- 二、根因守卫：只认源码文本 ----

const CODE_TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[`{}]/gu;
const TEST_CALL = /(?<![\w$.])(?:it|test)\s*\(/gu;
const TEST_NAME = /^\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/u;
const TRUNCATING_WRITE = /(?<![\w$])(?:writeFileSync|writeFile)\s*\(/gu;
const ANY_FILE_WRITE = /(?<![\w$])(?:writeFileSync|writeFile|appendFileSync|appendFile)\s*\(/u;
const SUBSCRIBE = /(?<![\w$])subscribeConversation\s*\(/u;
const ROTATION_ASSERT = /["'`]file_rotated["'`]/u;

interface GuardFinding { readonly kind: "violation" | "rotation_exempt"; readonly where: string; }
interface GuardScan { readonly balanced: boolean; readonly subscribingCases: number; readonly findings: readonly GuardFinding[]; }
interface TestCaseBody { readonly name: string; readonly start: number; readonly end: number; }

function blankRange(chars: string[], from: number, to: number): void {
  for (let k = from; k < to; k += 1) if (chars[k] !== "\n") chars[k] = " ";
}

function endOfTemplateText(src: string, start: number): { readonly end: number; readonly closed: boolean } {
  let k = start;
  while (k < src.length) {
    const c = src.charAt(k);
    if (c === "\\") k += 2;
    else if (c === "`") return { end: k + 1, closed: true };
    else if (c === "$" && src.charAt(k + 1) === "{") return { end: k + 2, closed: false };
    else k += 1;
  }
  return { end: src.length, closed: true };
}

// 抹掉模板字符串从 from 开始的一段文字：遇到 ` 收尾，遇到 ${ 记下进入表达式时的括号深度；返回接着扫的位置。
function maskTemplateText(src: string, chars: string[], from: number, exprDepths: number[], depth: number): number {
  const seg = endOfTemplateText(src, from);
  blankRange(chars, from, seg.closed ? seg.end - 1 : seg.end - 2);
  if (!seg.closed) exprDepths.push(depth);
  return seg.end;
}

// 把注释、字符串、模板字符串的文字部分抹成空格（${} 里的表达式保留为代码），位置不变，方便数括号。
function maskNonCode(src: string): { readonly code: string; readonly balanced: boolean } {
  const chars = src.split("");
  const exprDepths: number[] = [];
  let depth = 0;
  const re = new RegExp(CODE_TOKEN.source, "gu");
  for (let m = re.exec(src); m !== null; m = re.exec(src)) {
    const tok = m[0];
    const closesExpr = tok === "}" && exprDepths.at(-1) === depth;
    if (closesExpr) exprDepths.pop();
    if (tok === "`" || closesExpr) re.lastIndex = maskTemplateText(src, chars, m.index + 1, exprDepths, depth);
    else if (tok === "{") depth += 1;
    else if (tok === "}") depth -= 1;
    else blankRange(chars, m.index, m.index + tok.length);
  }
  return { code: chars.join(""), balanced: depth === 0 && exprDepths.length === 0 };
}

function nestingDepth(code: string, from: number, to: number): number {
  let depth = 0;
  for (let k = from; k < to; k += 1) {
    const c = code.charAt(k);
    if ("{([".includes(c)) depth += 1;
    else if ("})]".includes(c)) depth -= 1;
  }
  return depth;
}

function matchingBrace(code: string, open: number): number {
  let depth = 0;
  for (let k = open; k < code.length; k += 1) {
    if (code.charAt(k) === "{") depth += 1;
    else if (code.charAt(k) === "}" && --depth === 0) return k;
  }
  return code.length;
}

function findTestCases(src: string, code: string): TestCaseBody[] {
  const cases: TestCaseBody[] = [];
  for (const m of code.matchAll(TEST_CALL)) {
    if (nestingDepth(code, 0, m.index) !== 0) continue;
    const open = m.index + m[0].length;
    const bodyOpen = code.indexOf("{", code.indexOf("=>", open));
    cases.push({ name: TEST_NAME.exec(src.slice(open))?.[2] ?? "?", start: bodyOpen + 1, end: matchingBrace(code, bodyOpen) });
  }
  return cases;
}

// 订阅之前、写在用例顶层的 writeFileSync 是铺初始内容，放行；订阅之后的、或写在回调里（订阅后才跑）的都算订阅期间。
function classifyWrites(file: string, src: string, tc: TestCaseBody, body: string, subscribeAt: number): GuardFinding[] {
  const findings: GuardFinding[] = [];
  for (const w of body.matchAll(TRUNCATING_WRITE)) {
    if (w.index < subscribeAt && nestingDepth(body, 0, w.index) === 0) continue;
    const rest = body.slice(w.index + w[0].length);
    const nextWriteAt = rest.search(ANY_FILE_WRITE);
    const followUpEnd = tc.start + w.index + w[0].length + (nextWriteAt < 0 ? rest.length : nextWriteAt);
    const line = src.slice(0, tc.start + w.index).split("\n").length;
    const kind = ROTATION_ASSERT.test(src.slice(tc.start + w.index, followUpEnd)) ? "rotation_exempt" : "violation";
    findings.push({ kind, where: `${file}:${String(line)}「${tc.name}」` });
  }
  return findings;
}

function scanTailTest(file: string, src: string): GuardScan {
  const masked = maskNonCode(src);
  const findings: GuardFinding[] = [];
  let subscribingCases = 0;
  for (const tc of findTestCases(src, masked.code)) {
    const body = masked.code.slice(tc.start, tc.end);
    const subscribeAt = body.search(SUBSCRIBE);
    if (subscribeAt < 0) continue;
    subscribingCases += 1;
    findings.push(...classifyWrites(file, src, tc, body, subscribeAt));
  }
  return { balanced: masked.balanced, subscribingCases, findings };
}

const GUARDED_TAIL_TESTS = [
  { file: "segment3-review-regressions.test.ts", text: readFileSync(join(import.meta.dirname, "segment3-review-regressions.test.ts"), "utf8") },
  { file: "conversation-service.test.ts", text: readFileSync(join(import.meta.dirname, "conversation-service.test.ts"), "utf8") },
  { file: "conversation-new-session.test.ts", text: readFileSync(join(import.meta.dirname, "conversation-new-session.test.ts"), "utf8") },
  { file: "segment3-review3-regressions.test.ts", text: readFileSync(join(import.meta.dirname, "segment3-review3-regressions.test.ts"), "utf8") },
] as const;
const GUARD_SCANS = GUARDED_TAIL_TESTS.map((t) => ({ file: t.file, ...scanTailTest(t.file, t.text) }));
const kindsOf = (scan: GuardScan, kind: GuardFinding["kind"]): string[] => scan.findings.filter((f) => f.kind === kind).map((f) => f.where);

it("守卫自检：扫描器认得出铺初始内容、回调里的写、注释、模板里的括号、真追加和有意测轮换", () => {
  const sample = [
    'it("sample case", async () => {',
    '  writeFileSync(f1, "seed", "utf8");',
    '  const h = makeHarness({ send: () => { writeFileSync(f2, "hook", "utf8"); } });',
    '  // writeFileSync(f1, "commented out")',
    '  const sub = h.subscribeConversation(AGENT_1);',
    '  appendFileSync(f1, `${JSON.stringify({ a: "}" })}\\n`, "utf8");',
    '  writeFileSync(f1, `${JSON.stringify({ b: "{" })}\\n`, "utf8");',
    '  writeFileSync(f1, "rotated", "utf8");',
    '  expect(await next()).toMatchObject({ reason: "file_rotated" });',
    "});",
    'it("no subscribe", () => { writeFileSync(f1, "x", "utf8"); });',
  ].join("\n");
  const scan = scanTailTest("sample.test.ts", sample);
  expect([scan.balanced, scan.subscribingCases]).toEqual([true, 1]);
  expect(kindsOf(scan, "violation")).toEqual(["sample.test.ts:3「sample case」", "sample.test.ts:7「sample case」"]);
  expect(kindsOf(scan, "rotation_exempt")).toEqual(["sample.test.ts:8「sample case」"]);
});

it("守卫自检：4 个活跃跟读测试文件都解析得开、都扫到订阅中的用例，有意测 file_rotated 的那一处被放行", () => {
  expect(GUARD_SCANS.map((s) => [s.file, s.balanced, s.subscribingCases > 0])).toEqual(GUARDED_TAIL_TESTS.map((t) => [t.file, true, true]));
  expect(GUARD_SCANS.flatMap((s) => kindsOf(s, "rotation_exempt"))).toEqual([
    expect.stringMatching(/^conversation-service\.test\.ts:\d+「[^」]*detects rotation[^」]*」$/u),
  ]);
});

it("根因守卫：订阅期间不得用 writeFileSync 截断重写被跟读的会话文件来模拟追加，须改用 appendFileSync", () => {
  expect(
    GUARD_SCANS.flatMap((s) => kindsOf(s, "violation")),
    "截断重写会让跟读的 stat 落进 O_TRUNC 窗口时正确判为文件轮换、多出一条 reset，测试因此偶发失败（#756）",
  ).toEqual([]);
});
