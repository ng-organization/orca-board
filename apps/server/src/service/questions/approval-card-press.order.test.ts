import { afterEach, expect, it } from "vitest";
import { createNoopLogger, type ServerLogger } from "../../adapters/logger.ts";
import { readApprovalBox } from "./approval-box-screen.ts";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import {
  observeHandStartedClaude,
  type ObservedAsk,
  type ObservedCheckStep,
} from "./questions.observed-ask-test-fixture.ts";
import {
  calls,
  CWD,
  observeFileApproval,
  type FileAsk,
} from "./questions.observed-file-approval-test-fixture.ts";

const HOME = "/home/dev";
const RUNNING = "✻ Running… (esc to interrupt)";
const BASH_STATUS = "approve Bash: touch demo.txt && ls";
const INVENTORY = `${CWD}/inventory.txt`;
const EDIT_STATUS = `approve Update: ${INVENTORY}`;
const INITIAL_STATUS_MS = Date.parse("2026-12-23T09:16:12.000Z");

const opened: Array<ObservedAsk | FileAsk> = [];

afterEach(() => {
  for (const item of opened.splice(0)) item.close();
});

function replaceOnce(source: string, target: string, replacement: string): string {
  if (!source.includes(target)) throw new Error(`画面夹具缺少目标片段：${target}`);
  return source.replace(target, () => replacement);
}

it("调用先后顺序：查对话记录在读画面之前，读完画面到按键之间不再查记录，且读画面前后各向 herdr-core 读一次状态", async () => {
  const steps: ObservedCheckStep[] = [];
  const ask = observeFileApproval({
    rows: [calls("e1", "Edit", { file_path: INVENTORY, old_string: "count: 4", new_string: "count: 7" })],
    screens: [claudeScreen("approval-edit-single"), RUNNING],
    statusText: EDIT_STATUS,
    statusMs: INITIAL_STATUS_MS,
    onStep: (step) => { steps.push(step); },
  });
  opened.push(ask);
  const card = await ask.list();
  expect(card?.answerableOnBoard).toBe(true);

  steps.length = 0;
  expect(await ask.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
    ok: true,
  });
  expect(ask.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);

  const keysAt = steps.indexOf("keys");
  expect(keysAt).toBeGreaterThan(0);
  const beforeKeys = steps.slice(0, keysAt);
  const firstScreenAt = beforeKeys.indexOf("screen");
  const lastRecordAt = beforeKeys.lastIndexOf("record");
  expect(lastRecordAt, `按键前步骤序列：${beforeKeys.join(" -> ")}`).toBeGreaterThanOrEqual(0);
  expect(firstScreenAt, `按键前步骤序列：${beforeKeys.join(" -> ")}`).toBeGreaterThan(lastRecordAt);
  expect(beforeKeys.slice(firstScreenAt), "读完画面到按键之间不许再查记录").not.toContain("record");

  const statusBeforeScreen = beforeKeys.slice(0, firstScreenAt).includes("status");
  const statusAfterScreen = beforeKeys.slice(firstScreenAt + 1).includes("status");
  expect({ statusBeforeScreen, statusAfterScreen }).toEqual({ statusBeforeScreen: true, statusAfterScreen: true });
});

it("直接向 herdr-core 读状态：读画面前后两次 status_ms 不一样时不按键", async () => {
  const control = observeHandStartedClaude({
    screens: [claudeScreen("approval"), RUNNING],
    waitingKind: "approval",
    statusText: BASH_STATUS,
    statusMs: INITIAL_STATUS_MS,
  });
  opened.push(control);
  const controlCard = await control.list();
  expect(controlCard?.answerableOnBoard).toBe(true);
  expect(await control.answer(controlCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
    ok: true,
  });

  let checkingClick = false;
  let statusReadsInClick = 0;
  const changedBetween = observeHandStartedClaude({
    screens: [claudeScreen("approval"), RUNNING],
    waitingKind: "approval",
    statusText: BASH_STATUS,
    statusMs: INITIAL_STATUS_MS,
    onReadLiveTerminal: (current) => {
      if (!checkingClick) return current;
      statusReadsInClick += 1;
      return statusReadsInClick >= 2 ? { ...current, status_ms: INITIAL_STATUS_MS + 1_000 } : current;
    },
  });
  opened.push(changedBetween);
  const cardBetween = await changedBetween.list();
  expect(cardBetween?.answerableOnBoard).toBe(true);
  checkingClick = true;
  expect((await changedBetween.answer(cardBetween?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(
    false,
  );
  expect(changedBetween.terminal.keys()).toEqual([]);
});

it("直接向 herdr-core 读状态：实读 status_ms 与造卡时不一样或读状态报错时都不按键", async () => {
  const control = observeHandStartedClaude({
    screens: [claudeScreen("approval"), RUNNING],
    waitingKind: "approval",
    statusText: BASH_STATUS,
    statusMs: INITIAL_STATUS_MS,
  });
  opened.push(control);
  const controlCard = await control.list();
  expect(await control.answer(controlCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
    ok: true,
  });

  const staleMemory = observeHandStartedClaude({
    screens: [claudeScreen("approval"), RUNNING],
    waitingKind: "approval",
    statusText: BASH_STATUS,
    statusMs: INITIAL_STATUS_MS,
  });
  opened.push(staleMemory);
  const staleCard = await staleMemory.list();
  expect(staleCard?.answerableOnBoard).toBe(true);
  staleMemory.setLiveStatus({ statusMs: INITIAL_STATUS_MS + 2_000 });
  expect((await staleMemory.answer(staleCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(
    false,
  );
  expect(staleMemory.terminal.keys()).toEqual([]);

  let throwOnStatus = false;
  const brokenStatus = observeHandStartedClaude({
    screens: [claudeScreen("approval"), RUNNING],
    waitingKind: "approval",
    statusText: BASH_STATUS,
    statusMs: INITIAL_STATUS_MS,
    onReadLiveTerminal: (current) => {
      if (throwOnStatus) throw new Error("herdr status rpc failed");
      return current;
    },
  });
  opened.push(brokenStatus);
  const brokenCard = await brokenStatus.list();
  expect(brokenCard?.answerableOnBoard).toBe(true);
  throwOnStatus = true;
  expect((await brokenStatus.answer(brokenCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(
    false,
  );
  expect(brokenStatus.terminal.keys()).toEqual([]);
});

const OLD_OPTIONS_BLOCK = [
  " ❯ 1. Yes",
  "   2. Yes, and always allow access to",
  "      ~/demo-repo from this project",
  "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
  "   4. No",
].join("\n");

const SHIFTED_OPTIONS_BLOCK = [
  " ❯ 1. Yes, and always allow access to",
  "      ~/demo-repo from this project",
  "   2. Yes",
  "   3. No",
].join("\n");

it("按的号用点的时候从画面现读出来的允许、拒绝号：框原文一样但 Yes 和 No 的号变了，按的是新号", async () => {
  const baseScreen = claudeScreen("approval");
  const shiftedScreen = replaceOnce(baseScreen, OLD_OPTIONS_BLOCK, SHIFTED_OPTIONS_BLOCK);
  const terminalInfo = { state: "blocked", kind: "permission", message: BASH_STATUS, cwd: CWD, homeDir: HOME };
  const baseBox = readApprovalBox(baseScreen, terminalInfo);
  const shiftedBox = readApprovalBox(shiftedScreen, terminalInfo);
  if (!baseBox.ok || !shiftedBox.ok) throw new Error("前提不成立：测试构造的选项换号画面未被认框模块接受");
  expect(shiftedBox.box.original).toBe(baseBox.box.original);
  expect({ allow: shiftedBox.box.allowOption, deny: shiftedBox.box.denyOption }).toEqual({ allow: 2, deny: 3 });

  const allowAsk = observeHandStartedClaude({
    screens: [baseScreen, RUNNING],
    waitingKind: "approval",
    statusText: BASH_STATUS,
  });
  opened.push(allowAsk);
  const allowCard = await allowAsk.list();
  expect(allowCard?.answerableOnBoard).toBe(true);
  allowAsk.terminal.show(shiftedScreen, RUNNING);
  expect(await allowAsk.answer(allowCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
    ok: true,
  });
  expect(allowAsk.terminal.keys()).toEqual(["down", "enter"]);
  expect(allowAsk.terminal.taken()).toEqual([{ stop: 1, ticked: [] }]);

  const denyAsk = observeHandStartedClaude({
    screens: [baseScreen, RUNNING],
    waitingKind: "approval",
    statusText: BASH_STATUS,
  });
  opened.push(denyAsk);
  const denyCard = await denyAsk.list();
  expect(denyCard?.answerableOnBoard).toBe(true);
  denyAsk.terminal.show(shiftedScreen, RUNNING);
  expect(await denyAsk.answer(denyCard?.id ?? "q:obs_missing", { kind: "approval", decision: "deny" })).toMatchObject({
    ok: true,
  });
  expect(denyAsk.terminal.keys()).toEqual(["down", "down", "enter"]);
  expect(denyAsk.terminal.taken()).toEqual([{ stop: 2, ticked: [] }]);
});

it("按完以框没了或 status_ms 变了为过去：紧接着又弹一模一样的框时算按过去，且第二个框能出卡能按", async () => {
  const NEXT_ASKED_AT = "2026-12-23T09:16:15.000Z";
  const NEXT_STATUS_MS = Date.parse(NEXT_ASKED_AT);
  const baseScreen = claudeScreen("approval");

  let refAsk: ObservedAsk | null = null;
  const ask = observeHandStartedClaude({
    screens: [baseScreen, baseScreen, RUNNING],
    waitingKind: "approval",
    statusText: BASH_STATUS,
    statusMs: INITIAL_STATUS_MS,
    onAfterKeys: () => {
      if (refAsk !== null && refAsk.terminal.taken().length === 1) {
        refAsk.setLiveStatus({ statusMs: NEXT_STATUS_MS });
      }
    },
  });
  refAsk = ask;
  opened.push(ask);

  const firstCard = await ask.list();
  expect(firstCard?.answerableOnBoard).toBe(true);
  expect(await ask.answer(firstCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
    ok: true,
  });
  expect(ask.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);

  ask.waitAgain(NEXT_ASKED_AT);
  const secondCard = await ask.list();
  expect(secondCard?.answerableOnBoard).toBe(true);
  expect(secondCard?.id).not.toBe(firstCard?.id);

  const keysAfterFirst = ask.terminal.keys().length;
  expect((await ask.answer(firstCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
  expect(ask.terminal.keys()).toHaveLength(keysAfterFirst);

  expect(await ask.answer(secondCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
    ok: true,
  });
  expect(ask.terminal.taken()).toEqual([
    { stop: 0, ticked: [] },
    { stop: 0, ticked: [] },
  ]);
});

it("点击复核失败时日志里同样只有原因代号，没有画面内容、命令或路径", async () => {
  const allLogs: Array<{ readonly event: string; readonly fields: unknown }> = [];
  const capture = (event: string, fields?: Readonly<Record<string, unknown>>): void => {
    allLogs.push({ event, fields });
  };
  const logger: ServerLogger = {
    ...createNoopLogger(),
    operation: capture,
    debug: capture,
    info: capture,
    warn: capture,
    error: capture,
  };
  const cmd = "echo canary-click-cmd-secret";
  const goodScreen = replaceOnce(claudeScreen("approval"), "\n touch demo.txt && ls\n", `\n ${cmd}\n`);
  const badScreen = replaceOnce(goodScreen, `\n ${cmd}\n`, "\n echo CANARY_CLICK_SCREEN_DIFF… [+80 chars]\n");

  const ask = observeHandStartedClaude({
    screens: [goodScreen, RUNNING],
    waitingKind: "approval",
    statusText: `approve Bash: ${cmd}`,
    logger,
  });
  opened.push(ask);
  const card = await ask.list();
  expect(card?.answerableOnBoard).toBe(true);

  allLogs.length = 0;
  ask.terminal.show(badScreen);
  expect((await ask.answer(card?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
  expect(ask.terminal.keys()).toEqual([]);
  expect(allLogs.length).toBeGreaterThan(0);

  const dumped = JSON.stringify(allLogs);
  for (const forbidden of ["canary-click-cmd-secret", "CANARY_CLICK_SCREEN_DIFF", "Bash command", "Do you want to proceed?"]) {
    expect(dumped).not.toContain(forbidden);
  }
});
