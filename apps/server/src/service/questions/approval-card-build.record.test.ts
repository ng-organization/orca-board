import { afterEach, expect, it } from "vitest";
import { claudeScreen } from "./questions.claude-terminal-test-fixture.ts";
import {
  calls,
  CWD,
  observeFileApproval,
  type FileAsk,
  type Row,
} from "./questions.observed-file-approval-test-fixture.ts";

const RUNNING = "✻ Running… (esc to interrupt)";
const INVENTORY = `${CWD}/inventory.txt`;
const OTHER_FILE = `${CWD}/other.txt`;

const opened: FileAsk[] = [];

afterEach(() => {
  for (const item of opened.splice(0)) item.close();
});

const editCall = (id: string, filePath: string = INVENTORY): Row =>
  calls(id, "Edit", { file_path: filePath, old_string: "count: 4", new_string: "count: 7" });
const bashCall = (id: string, command: string): Row =>
  calls(id, "Bash", { command, description: "Run shell command" });

it("对话记录否决：记录里还没有这次调用能点；另有同一文件改动或 sed -i 在等时不能点也不按键", async () => {
  const editScreen = claudeScreen("approval-edit-single");
  const statusText = `approve Update: ${INVENTORY}`;

  for (const okRows of [[], [editCall("e1", INVENTORY), editCall("e2", OTHER_FILE)]] as const) {
    const okAsk = observeFileApproval({ rows: okRows, screens: [editScreen, RUNNING], statusText });
    opened.push(okAsk);
    const okCard = await okAsk.list();
    expect(okCard?.answerableOnBoard).toBe(true);
    expect(await okAsk.answer(okCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
      ok: true,
    });
    expect(okAsk.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);
  }

  for (const vetoRows of [
    [editCall("e1", INVENTORY), editCall("e2", INVENTORY)],
    [editCall("e1", INVENTORY), bashCall("b1", "sed -i 's/4/9/g' inventory.txt")],
    [bashCall("b1", "sed -i.bak 's/rope/wire/' notes.txt")],
  ] as const) {
    const vetoAsk = observeFileApproval({ rows: vetoRows, screens: [editScreen, RUNNING], statusText });
    opened.push(vetoAsk);
    const vetoCard = await vetoAsk.list();
    expect(vetoCard?.answerableOnBoard).toBe(false);
    expect((await vetoAsk.answer(vetoCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(false);
    expect((await vetoAsk.answer(vetoCard?.id ?? "q:obs_missing", { kind: "approval", decision: "deny" })).ok).toBe(false);
    expect(vetoAsk.terminal.keys()).toEqual([]);
  }
});

it("对话记录后来补写了：不多出一张卡；框认不出时不退回记录去按", async () => {
  const bashStatus = "approve Bash: touch demo.txt && ls";
  const ask = observeFileApproval({ rows: [], screens: [claudeScreen("approval"), RUNNING], statusText: bashStatus });
  opened.push(ask);
  const firstList = await ask.listAll();
  expect(firstList).toHaveLength(1);
  const firstCard = firstList[0];
  expect(firstCard?.answerableOnBoard).toBe(true);

  ask.record(calls("b1", "Bash", { command: "touch demo.txt && ls", description: "Create demo.txt and list directory contents" }));
  const secondList = await ask.listAll();
  expect(secondList).toHaveLength(1);
  expect(secondList[0]).toMatchObject({ id: firstCard?.id, answerableOnBoard: true });
  expect(await ask.answer(firstCard?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).toMatchObject({
    ok: true,
  });
  expect(ask.terminal.taken()).toEqual([{ stop: 0, ticked: [] }]);

  const fallbackAsk = observeFileApproval({
    rows: [calls("b1", "Bash", { command: "touch demo.txt && ls", description: "Create demo.txt and list directory contents" })],
    screens: [claudeScreen("approval-scrolled")],
    statusText: bashStatus,
  });
  opened.push(fallbackAsk);
  const fallbackList = await fallbackAsk.listAll();
  expect(fallbackList).toHaveLength(1);
  expect(fallbackList[0]?.answerableOnBoard).toBe(false);
  expect((await fallbackAsk.answer(fallbackList[0]?.id ?? "q:obs_missing", { kind: "approval", decision: "allow" })).ok).toBe(
    false,
  );
  expect(fallbackAsk.terminal.keys()).toEqual([]);
});
