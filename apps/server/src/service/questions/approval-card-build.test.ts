import type { PendingQuestion } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { createNoopLogger, type ServerLogger } from "../../adapters/logger.ts";
import { readApprovalBox } from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import { observeHandStartedClaude, type ObservedAsk } from "./questions.observed-ask-test-fixture.ts";
import { CWD } from "./questions.observed-file-approval-test-fixture.ts";

const HOME = "/home/dev";
const OTHER_HOME = "/home/other";
const MARKER = "〈HOME〉";
const DASH_200 = "╌".repeat(200);
const RUNNING = "✻ Running… (esc to interrupt)";

const opened: ObservedAsk[] = [];

afterEach(() => {
  for (const item of opened.splice(0)) item.close();
});

function replaceOnce(source: string, target: string, replacement: string): string {
  if (!source.includes(target)) throw new Error(`画面夹具缺少目标片段：${target}`);
  return source.replace(target, () => replacement);
}

function expectedShownOf(screen: string, message: string): string {
  const reading = readApprovalBox(screen, {
    state: "blocked",
    kind: "permission",
    message,
    cwd: CWD,
    homeDir: HOME,
  });
  if (!reading.ok) throw new Error(`预期实录画面可认出批准框，实际返回：${reading.reason}`);
  return reading.box.shown;
}

function shownBlocksOn(card: PendingQuestion | null): readonly string[] {
  const detail = card?.approval;
  if (detail === undefined) return [];
  const first = detail.command !== null ? [detail.command] : [];
  const second = detail.inputPreview !== null && detail.inputPreview !== detail.command ? [detail.inputPreview] : [];
  return [...first, ...second];
}

function readStringField(target: object, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val: unknown = Reflect.get(target, key);
    if (typeof val === "string" && val.trim().length > 0) return val;
  }
  return null;
}

function readOnlyReasonOf(card: PendingQuestion | null, rawStatusMsg: string): string | null {
  if (card === null) return null;
  const keys = ["readOnlyReason", "refusalReason", "unanswerableReason", "reason"];
  const direct = readStringField(card, keys) ?? (card.approval !== undefined ? readStringField(card.approval, keys) : null);
  if (direct !== null) return direct;
  const summary = card.approval?.summary?.trim() ?? "";
  return summary.length > 0 && summary !== rawStatusMsg ? summary : null;
}

function makeRecordingLogger(): {
  readonly logger: ServerLogger;
  readonly warns: Array<{ readonly event: string; readonly fields: Readonly<Record<string, unknown>> | undefined }>;
  readonly allLogs: Array<{ readonly level: string; readonly event: string; readonly fields: unknown }>;
} {
  const warns: Array<{ readonly event: string; readonly fields: Readonly<Record<string, unknown>> | undefined }> = [];
  const allLogs: Array<{ readonly level: string; readonly event: string; readonly fields: unknown }> = [];
  const record = (level: string) => (event: string, fields?: Readonly<Record<string, unknown>>): void => {
    allLogs.push({ level, event, fields });
    if (level === "warn") warns.push({ event, fields });
  };
  const logger: ServerLogger = {
    ...createNoopLogger(),
    operation: record("operation"),
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
  };
  return { logger, warns, allLogs };
}

const OVERWRITE_SCREEN = replaceOnce(
  claudeScreen("approval-overwrite-eol"),
  `${DASH_200}\n${DASH_200}`,
  `${DASH_200}\n 1 -uno\n 1 +dos\n${DASH_200}`,
);
const CREATE_SCREEN = replaceOnce(
  replaceOnce(
    replaceOnce(claudeScreen("approval-overwrite-eol"), "\n Overwrite file\n", "\n Create file\n"),
    " Do you want to overwrite crlf.txt?",
    " Do you want to create crlf.txt?",
  ),
  `${DASH_200}\n${DASH_200}`,
  `${DASH_200}\n 1  uno\n 2  dos\n${DASH_200}`,
);

it.each([
  {
    label: "Bash 实录框",
    screen: claudeScreen("approval"),
    statusText: "approve Bash: touch demo.txt && ls",
    denyStop: 3,
  },
  {
    label: "Update 实录框",
    screen: claudeScreen("approval-edit-single"),
    statusText: `approve Update: ${CWD}/inventory.txt`,
    denyStop: 2,
  },
  {
    label: "Write 覆盖框",
    screen: OVERWRITE_SCREEN,
    statusText: `approve Write: ${CWD}/crlf.txt`,
    denyStop: 2,
  },
  {
    label: "Write 新建框",
    screen: CREATE_SCREEN,
    statusText: `approve Write: ${CWD}/crlf.txt`,
    denyStop: 2,
  },
])("三种状态与实录画面（$label）各出一张可点的卡：卡上是框原文，只有允许这一次和拒绝", async ({
  screen,
  statusText,
  denyStop,
}) => {
  const allowAsk = observeHandStartedClaude({ screens: [screen, RUNNING], waitingKind: "approval", statusText });
  opened.push(allowAsk);
  const card = await allowAsk.list();
  expect(card).toMatchObject({ source: "observed", kind: "approval", answerableOnBoard: true });
  expect(shownBlocksOn(card)).toEqual([expectedShownOf(screen, statusText)]);
  expect(card?.approval?.suggestions).toEqual([]);

  const cardId = card?.id ?? "q:obs_missing";
  const withSuggestion = await allowAsk.answer(cardId, {
    kind: "approval",
    decision: "allow",
    selectedSuggestionIndexes: [0],
  });
  expect(withSuggestion.ok).toBe(false);
  expect(allowAsk.terminal.keys()).toEqual([]);

  expect(await allowAsk.answer(cardId, { kind: "approval", decision: "allow" })).toMatchObject({ ok: true });
  expect(allowAsk.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);
  expect(allowAsk.terminal.stray()).toEqual([]);

  const denyAsk = observeHandStartedClaude({ screens: [screen, RUNNING], waitingKind: "approval", statusText });
  opened.push(denyAsk);
  const denyCard = await denyAsk.list();
  expect(await denyAsk.answer(denyCard?.id ?? "q:obs_missing", { kind: "approval", decision: "deny" })).toMatchObject({
    ok: true,
  });
  expect(denyAsk.terminal.taken()).toEqual([{ stop: denyStop, ticked: [] }]);
  expect(denyAsk.terminal.stray()).toEqual([]);
});

it("带自己主目录的命令：卡上是记号、没有全名；点允许能按下去，比对用没换过的原文", async () => {
  const cmd = `ls ${HOME}/demo-repo && cat "${HOME}/notes.txt"`;
  const statusText = `approve Bash: ${cmd}`;
  const screen = replaceOnce(claudeScreen("approval"), "\n touch demo.txt && ls\n", `\n ${cmd}\n`);

  const ask = observeHandStartedClaude({ screens: [screen, RUNNING], waitingKind: "approval", statusText, homeDir: HOME });
  opened.push(ask);
  const card = await ask.list();
  expect(card?.answerableOnBoard).toBe(true);
  expect(shownBlocksOn(card)).toEqual([expectedShownOf(screen, statusText)]);
  expect(shownBlocksOn(card)[0]).toContain(`ls ${MARKER}/demo-repo && cat "${MARKER}/notes.txt"`);
  expect(JSON.stringify(card)).not.toContain(HOME);

  expect(await ask.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({ ok: true });
  expect(ask.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);

  const markerOnScreen = replaceOnce(screen, cmd, `ls ${MARKER}/demo-repo && cat "${MARKER}/notes.txt"`);
  const spoofAsk = observeHandStartedClaude({ screens: [screen, RUNNING], waitingKind: "approval", statusText, homeDir: HOME });
  opened.push(spoofAsk);
  const spoofCard = await spoofAsk.list();
  spoofAsk.terminal.show(markerOnScreen, RUNNING);
  expect(await spoofAsk.answer(spoofCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
    ok: false,
  });
  expect(spoofAsk.terminal.keys()).toEqual([]);
});

it.each([
  {
    label: "长命令滚出屏（↑ 57 more lines）",
    screen: claudeScreen("approval-scrolled"),
    statusText: "approve Bash: cat ./canary-cmd-alpha.txt",
    forbiddenInLogs: ["canary-cmd-alpha", "↑ 57 more lines", "Do you want to proceed?"],
  },
  {
    label: "框内出现省略记号 … [+120 chars]",
    screen: replaceOnce(
      claudeScreen("approval"),
      "\n touch demo.txt && ls\n",
      "\n echo CANARY_SCREEN_BODY_ROW… [+120 chars]\n",
    ),
    statusText: "approve Bash: echo CANARY_SCREEN_BODY_ROW… [+120 chars]",
    forbiddenInLogs: ["CANARY_SCREEN_BODY_ROW", "Bash command", "Do you want to proceed?"],
  },
  {
    label: "覆盖旧文件一行增删都没有",
    screen: claudeScreen("approval-overwrite-eol"),
    statusText: `approve Write: ${CWD}/crlf.txt`,
    forbiddenInLogs: ["crlf.txt", HOME, "Overwrite file", "Do you want to overwrite"],
  },
  {
    label: "命令带别人的主目录",
    screen: replaceOnce(claudeScreen("approval"), "\n touch demo.txt && ls\n", `\n cat ${OTHER_HOME}/canary-vault.txt\n`),
    statusText: `approve Bash: cat ${OTHER_HOME}/canary-vault.txt`,
    forbiddenInLogs: ["canary-vault.txt", OTHER_HOME, HOME, "Bash command"],
  },
])("状态说在等批准而框认不出（$label）：只读、带原因、附画面、记告警，且日志不含命令路径和画面内容", async ({
  screen,
  statusText,
  forbiddenInLogs,
}) => {
  const control = observeHandStartedClaude({
    screens: [claudeScreen("approval"), RUNNING],
    waitingKind: "approval",
    statusText: "approve Bash: touch demo.txt && ls",
  });
  opened.push(control);
  const controlCard = await control.list();
  expect(controlCard?.answerableOnBoard).toBe(true);
  expect(await control.answer(controlCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
    ok: true,
  });

  const { logger, warns, allLogs } = makeRecordingLogger();
  const ask = observeHandStartedClaude({ screens: [screen], waitingKind: "approval", statusText, logger, homeDir: HOME });
  opened.push(ask);
  const card = await ask.list();
  expect(card).toMatchObject({ kind: "approval", answerableOnBoard: false });
  expect(readOnlyReasonOf(card, statusText)).not.toBeNull();
  expect((card?.observedFallbackScreen ?? "").length).toBeGreaterThan(0);
  expect(card?.observedFallbackScreen ?? "").not.toContain(HOME);
  expect(card?.observedFallbackScreen ?? "").not.toContain(OTHER_HOME);

  const forced = await ask.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" });
  expect(forced.ok).toBe(false);
  expect(ask.terminal.keys()).toEqual([]);

  expect(warns.length).toBeGreaterThan(0);
  const serializedLogs = JSON.stringify(allLogs);
  for (const secret of forbiddenInLogs) {
    expect(serializedLogs).not.toContain(secret);
  }
});
