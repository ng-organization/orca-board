import type {
  AgentId,
  ApprovalAnswerPayload,
  ObservedScreenMismatchReason,
  TerminalId,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../../adapters/herdr-dispatch.ts";
import type { HerdrTerminal } from "../../adapters/herdr-types.ts";
import type { BoardService } from "../board-service.ts";
import { stripApprovalDiffPanel } from "./approval-box-panel.ts";
import { isSameApprovalBox, readApprovalBox } from "./approval-box-screen.ts";
import {
  makeApprovalBoxCardId,
  toApprovalTerminal,
  type ScreenApprovalCardSource,
} from "./screen-approval-card.ts";

const POST_KEYS_RETRY_DELAYS_MS: readonly number[] = [50, 100, 150, 200];
const FULL_HORIZONTAL_RULE_RE = /^\u2500{20,}$/u;
const FIRST_OPTION_ROW_RE = /^ *[\u276f>\u203a\u2192]? *1\.\s+\S/u;
const OPTION_ROW_RE = /^( *)([\u276f>\u203a\u2192])?( *)(\d+)\.\s+\S/u;

export interface VerifyScreenApprovalPressParams {
  readonly agentId: AgentId;
  readonly terminalId: TerminalId;
  readonly hcAddress: string;
  readonly boardService: BoardService;
  readonly herdrDispatch: HerdrDispatchPort;
  readonly sendKeys: NonNullable<HerdrDispatchPort["sendTerminalKeys"]>;
  readonly approvalCard: ScreenApprovalCardSource;
  readonly payload: ApprovalAnswerPayload;
  readonly homeDir: string | undefined;
  readonly isSameStop: () => boolean;
  readonly sleep: (ms: number) => Promise<void>;
  readonly readScreenText: (boardService: BoardService, terminalId: TerminalId) => Promise<string | null>;
  readonly sendKeysSafely: (
    sendKeys: NonNullable<HerdrDispatchPort["sendTerminalKeys"]>,
    hcAddress: string,
    keys: readonly string[],
  ) => Promise<boolean>;
}

async function readLiveTerminalSafely(
  getTerminal: NonNullable<HerdrDispatchPort["getTerminal"]>,
  hcAddress: string,
): Promise<HerdrTerminal | null> {
  try {
    return await getTerminal({ terminal: hcAddress });
  } catch (err: unknown) {
    return err instanceof Error ? null : null;
  }
}

function isConsistentLiveApprovalTerminal(
  before: HerdrTerminal,
  after: HerdrTerminal,
  expectedStatusMs: number,
): boolean {
  if (before.state !== "live" || after.state !== "live") return false;
  if (typeof before.status_ms !== "number" || typeof after.status_ms !== "number") return false;
  if (before.status_ms !== after.status_ms || before.status_ms !== expectedStatusMs) return false;
  if (before.cwd !== after.cwd) return false;
  return (
    before.status?.state === after.status?.state &&
    before.status?.kind === after.status?.kind &&
    before.status?.msg === after.status?.msg
  );
}

function optionNumberColumn(match: RegExpExecArray): number {
  return (match[1]?.length ?? 0) + (match[2]?.length ?? 0) + (match[3]?.length ?? 0);
}

function scanCursorOptionFromAt(
  lines: readonly string[],
  firstOptAt: number,
  targetCol: number,
): number | null {
  let expectedNumber = 1;
  let cursorOption: number | null = null;
  for (let idx = firstOptAt; idx < lines.length; idx += 1) {
    const row = lines[idx] ?? "";
    if (row.trim().length === 0) break;
    const match = OPTION_ROW_RE.exec(row);
    if (match === null) continue;
    const num = Number.parseInt(match[4] ?? "0", 10);
    if (optionNumberColumn(match) !== targetCol || num !== expectedNumber) return null;
    if (match[2] !== undefined) {
      if (cursorOption !== null) return null;
      cursorOption = num;
    }
    expectedNumber += 1;
  }
  return cursorOption;
}

function findApprovalBoxCursorOption(rawScreen: string): number | null {
  const { lines } = stripApprovalDiffPanel(rawScreen);
  const topRuleAt = lines.findLastIndex((row) => FULL_HORIZONTAL_RULE_RE.test(row));
  if (topRuleAt < 0) return null;
  const columns = (lines[topRuleAt] ?? "").length;
  const dashedLine = "\u254c".repeat(columns);
  const bottomDashAt = lines.findLastIndex((row, at) => at > topRuleAt && row === dashedLine);
  if (bottomDashAt < 0) return null;
  const firstOptOffset = lines
    .slice(bottomDashAt + 1)
    .findIndex((row) => FIRST_OPTION_ROW_RE.test(row));
  if (firstOptOffset < 0) return null;
  const firstOptAt = bottomDashAt + 1 + firstOptOffset;
  const firstMatch = OPTION_ROW_RE.exec(lines[firstOptAt] ?? "");
  if (firstMatch === null) return null;
  return scanCursorOptionFromAt(lines, firstOptAt, optionNumberColumn(firstMatch));
}

function buildOptionMoveKeys(fromOption: number, toOption: number): readonly string[] {
  if (toOption > fromOption) {
    return Array.from({ length: toOption - fromOption }, () => "down");
  }
  if (toOption < fromOption) {
    return Array.from({ length: fromOption - toOption }, () => "up");
  }
  return [];
}

function didLiveStatusAdvance(terminal: HerdrTerminal, expectedStatusMs: number): boolean {
  return (
    terminal.state !== "live" ||
    terminal.status_ms !== expectedStatusMs ||
    terminal.status?.state !== "blocked" ||
    terminal.status.kind !== "permission"
  );
}

async function confirmScreenApprovalCleared(params: {
  readonly boardService: BoardService;
  readonly terminalId: TerminalId;
  readonly hcAddress: string;
  readonly getTerminal: NonNullable<HerdrDispatchPort["getTerminal"]>;
  readonly readScreenText: (boardService: BoardService, terminalId: TerminalId) => Promise<string | null>;
  readonly expectedStatusMs: number;
  readonly expectedBoxOriginal: string;
  readonly sleep: (ms: number) => Promise<void>;
}): Promise<ObservedScreenMismatchReason | null> {
  for (let attempt = 0; attempt <= POST_KEYS_RETRY_DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) await params.sleep(POST_KEYS_RETRY_DELAYS_MS[attempt - 1] ?? 200);
    const afterScreen = await params.readScreenText(params.boardService, params.terminalId);
    if (afterScreen === null) return "post_key_screen_read_failed";
    const boxStillShown = stripApprovalDiffPanel(afterScreen).lines.join("\n").includes(params.expectedBoxOriginal);
    if (!boxStillShown) return null;
    const afterTerminal = await readLiveTerminalSafely(params.getTerminal, params.hcAddress);
    if (afterTerminal !== null && didLiveStatusAdvance(afterTerminal, params.expectedStatusMs)) {
      return null;
    }
  }
  return "screen_unchanged_after_keys";
}

export async function verifyAndPressScreenApprovalBox(
  params: VerifyScreenApprovalPressParams,
): Promise<ObservedScreenMismatchReason | null> {
  if (params.herdrDispatch.getTerminal === undefined) return "screen_read_failed";
  if ((params.payload.selectedSuggestionIndexes?.length ?? 0) > 0) return "option_missing";
  const getTerminal = params.herdrDispatch.getTerminal.bind(params.herdrDispatch);

  const statusBefore = await readLiveTerminalSafely(getTerminal, params.hcAddress);
  if (statusBefore === null) return "screen_read_failed";

  const beforeScreen = await params.readScreenText(params.boardService, params.terminalId);
  if (beforeScreen === null) return "screen_read_failed";

  const statusAfter = await readLiveTerminalSafely(getTerminal, params.hcAddress);
  if (statusAfter === null) return "screen_read_failed";

  if (!isConsistentLiveApprovalTerminal(statusBefore, statusAfter, params.approvalCard.statusMs)) {
    return "prompt_not_on_screen";
  }

  const reading = readApprovalBox(beforeScreen, toApprovalTerminal(statusAfter, params.homeDir));
  if (!reading.ok) return "command_mismatch";

  const liveBaseId = makeApprovalBoxCardId(params.agentId, params.approvalCard.statusMs, reading.box.original);
  if (liveBaseId !== params.approvalCard.baseId || !isSameApprovalBox(params.approvalCard.box, reading.box)) {
    return "command_mismatch";
  }

  const cursorOption = findApprovalBoxCursorOption(beforeScreen);
  if (cursorOption === null) return "cursor_not_found";
  const targetOption = params.payload.decision === "allow"
    ? reading.box.allowOption
    : reading.box.denyOption;
  const keys = [...buildOptionMoveKeys(cursorOption, targetOption), "enter"];
  if (!params.isSameStop()) return "prompt_not_on_screen";

  if (!(await params.sendKeysSafely(params.sendKeys, params.hcAddress, keys))) {
    return "post_key_send_failed";
  }

  return confirmScreenApprovalCleared({
    boardService: params.boardService,
    terminalId: params.terminalId,
    hcAddress: params.hcAddress,
    getTerminal,
    readScreenText: params.readScreenText,
    expectedStatusMs: params.approvalCard.statusMs,
    expectedBoxOriginal: reading.box.original,
    sleep: params.sleep,
  });
}
