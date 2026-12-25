// 过启动框的单测：画面照真起抓的画，认框走真规矩，查核目录、只确认一次、失败怎么写。整条路的验收在 testing/work-groups-first-trust.test.ts。
import { LOCAL_MACHINE_CODE, deriveLocalProjectId, type MachineCode, type ProjectSummary } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrStatus, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import { addDirectoryDialog, apiKeyDialog, renderDialog, trustDialog, type Dialog } from "../testing/claude-startup-dialogs-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { AGY_TRUST } from "../testing/watchdog-screens-1168-test-fixture.ts";
import { deliverFirstMessage } from "./work-group-first-message.ts";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const CWD = "/work/wt";
const MAIN = "/work/main";
const HOME = "/home/someone";
/** 框上面留着的旧输出，不许带进报错和日志。 */
const ABOVE = [" SCREEN-MARK"];
const trustAt = (directory: string, rest: Partial<Parameters<typeof trustDialog>[0]> = {}): Dialog => trustDialog({ directory, above: ABOVE, ...rest });
const PROJECT: ProjectSummary = { kind: "local", id: deriveLocalProjectId(LOCAL_MACHINE_CODE, MAIN), machineCode: LOCAL_MACHINE_CODE, name: "main" };
const SPACED = "/work/with some words/that wraps at a space/repo";

interface Setup {
  /** 不给就是这次目录的信任框。 */
  readonly dialog?: Dialog;
  /** 光标起先在第几项，-1 是哪儿都没有；不给就照框自己的。 */
  readonly cursor?: number;
  readonly cwd?: string;
  readonly machine?: string;
  readonly machineCode?: MachineCode;
  /** 起的是 PROJECT 的角色，认仓库归哪个项目用它。 */
  readonly resolveProject?: ProjectResolverPort["resolveProject"];
  /** 起来以后过多久才画出框，之前是空屏。 */
  readonly appearsAfterMs?: number;
  readonly keysFail?: boolean;
  /** 按了确认框也不走。 */
  readonly stuck?: boolean;
  /** 按下回车以后发生的事。 */
  readonly afterEnter?: (screen: Screen) => void;
  /** 核目录每条命令跑完时发生的事。 */
  readonly whileChecking?: (screen: Screen) => void;
  /** 每次读屏时发生的事，`reads` 从 1 数。 */
  readonly onRead?: (screen: Screen, reads: number) => void;
  readonly adapter?: "builtin:claude_code" | "builtin:agy";
  /** 整屏照这段字画，不用 `dialog`。 */
  readonly rawScreen?: string;
  /** 框后面还跟着的正文。 */
  readonly below?: string;
  readonly reportsStatus?: boolean;
  /** 框开着时程序报的状态，不给就照框自己的。 */
  readonly status?: (reads: number) => HerdrStatus;
}

/** 屏上现在的样子，测试可以半路改。 */
interface Screen {
  dialog: Dialog;
  cursor: number;
  complete: boolean;
}

async function run(setup: Setup) {
  const { cwd = CWD, machine = LOCAL_MACHINE_CODE, keysFail = false, stuck = false } = setup;
  const address = machine === LOCAL_MACHINE_CODE ? "t9" : `${machine}/t9`;
  const core = new FakeWorkGroupCore("/srv");
  await core.addTerminal(address);
  const dialog = setup.dialog ?? trustDialog({ directory: cwd, above: ABOVE });
  const screen: Screen = { dialog, cursor: setup.cursor ?? dialog.initialCursor, complete: true };
  let reads = 0;
  let open = true;
  const startedAt = Date.now();
  const keys: string[] = [];
  const execs: RemoteExecParams[] = [];
  const logs: string[] = [];
  const log = (event: string, fields?: unknown): void => { logs.push(`${event} ${JSON.stringify(fields)}`); };
  const outcome = deliverFirstMessage({
    herdrClient: {
      ...core.client,
      listTerminals: async (all) => {
        const listed = await core.client.listTerminals(all);
        const status = setup.reportsStatus === false ? null : open ? setup.status?.(reads) ?? screen.dialog.status : { state: "idle" as const };
        return { ...listed, terminals: listed.terminals.map((terminal) => ({ ...terminal, reported: status !== null, status })) };
      },
      readTerminalScreen: () => {
        reads += 1;
        setup.onRead?.(screen, reads);
        if (Date.now() - startedAt < (setup.appearsAfterMs ?? 0)) return Promise.resolve({ text: "", complete: true, how: "plain" });
        return Promise.resolve({ text: open ? `${setup.rawScreen ?? renderDialog(screen.dialog, screen.cursor)}${setup.below ?? ""}` : "", complete: screen.complete, how: "plain" });
      },
      execOnMachine: (params) => {
        execs.push(params);
        const text = params.argv.join(" ");
        setup.whileChecking?.(screen);
        if (text.includes("--git-common-dir")) {
          const stripped =
            (params.argv[0] === "sh" || params.argv[0] === "bash") && /\/\.{2}\b|\bcd\s+(?:--\s+)?\.{2}\b|\bdirname\b|%\/\\?\.git/u.test(text);
          return Promise.resolve(fakeHcExecResult({ stdout: `${stripped ? MAIN : `${MAIN}/.git`}\n` }));
        }
        if (text.includes("worktree") && text.includes("list") && text.includes("--porcelain")) {
          return Promise.resolve(fakeHcExecResult({ stdout: `worktree ${MAIN}\n\n` }));
        }
        return Promise.resolve(fakeHcExecResult({ stdout: `${text.endsWith("cd && pwd -P") ? HOME : params.argv.at(-1) ?? ""}\n` }));
      },
    },
    herdrDispatch: {
      ...core.dispatch,
      sendTerminalKeys: (params) => {
        keys.push(...params.keys);
        if (keysFail) return Promise.reject(new Error("raw key failure"));
        for (const key of params.keys) {
          if (key === "down") screen.cursor += 1;
          if (key === "enter" && !stuck) open = false;
          if (key === "enter") setup.afterEnter?.(screen);
        }
        return Promise.resolve({ status: "blocked", turn: 0 });
      },
    },
    logger: { ...createNoopLogger(), info: log, warn: log },
    address, prompt: "go", program: { id: "claude_code", adapter: setup.adapter ?? "builtin:claude_code", statusReporting: setup.reportsStatus === false ? "unknown" : "osc7501" },
    place: {
      cwd, machine, ...(setup.machineCode !== undefined ? { machineCode: setup.machineCode } : {}),
      ...(setup.resolveProject !== undefined ? { projectId: PROJECT.id, projectResolver: { resolveProject: setup.resolveProject } } : {}),
    },
  }).then((value) => JSON.stringify(value), (err: unknown) => String(err));
  await vi.advanceTimersByTimeAsync(130_000);
  return { outcome: await outcome, keys, execs, sent: core.sends.map((send) => send.text), logs: logs.join("\n") };
}

it("目录对得上：先把光标移过去，看到移到了才确认一次，记日志，再送第一句话", async () => {
  const { outcome, keys, sent, logs } = await run({});
  expect(outcome).toBe('{"trustConfirmed":"directory"}');
  expect(keys).toEqual(["down", "enter"]);
  expect(sent).toEqual(["go"]);
  expect(logs).toMatch(/work_group_trust_confirmed.*t9/u);
  expect(logs).not.toMatch(/\/work|SCREEN-MARK/u);
});

it("起在远端设备上：核目录的命令都发到那台", async () => {
  const { outcome, execs } = await run({ machine: "box2" });
  expect(outcome).toBe('{"trustConfirmed":"directory"}');
  expect(execs.length).toBeGreaterThan(0);
  expect(execs.every((exec) => exec.machineName === "box2" && exec.onLocalCore === undefined)).toBe(true);
});

const refused: readonly (readonly [string, Setup, RegExp])[] = [
  ["屏上是另一个目录", { dialog: trustAt(`${CWD}-2`) }, /does not match/u],
  ["屏上是上级", { dialog: trustAt("/work", { scope: "repository" }) }, /parent directory.*repository root/u],
  ["屏上目录读不准", { cwd: SPACED, dialog: trustAt(SPACED, { columns: 40 }) }, /could not be verified/u],
  ["就在主目录里起", { cwd: HOME }, /home directory/u],
  ["屏上是主目录的上级", { cwd: "/home" }, /home directory/u],
  ["在 git worktree 里起、Opened from 对不上（标准 2、标准 4）", { dialog: trustAt(MAIN, { openedFrom: `${CWD}-2`, scope: "repository" }) }, /does not match/u],
  ["在 git worktree 里起、没给项目没法核仓库归谁（标准 2、标准 4）", { dialog: trustAt(MAIN, { openedFrom: CWD, scope: "repository" }) }, /trust dialog.*(?:could not be verified|project|repository)/iu],
  ["同意的范围还带上主目录", { dialog: trustAt(CWD, { scope: "repository and home" }) }, /wording or layout/u],
  ["光标在哪看不出来", { cursor: -1 }, /wording or layout/u],
  ["加目录的框", { dialog: addDirectoryDialog(CWD, ABOVE) }, /add a directory/u],
  ["不认识的框", { dialog: apiKeyDialog("...789", ABOVE) }, /unrecognized/u],
];
for (const [name, setup, wording] of refused) it(`${name}：一个键都不按、不发话，报错写明停在哪一类框`, async () => {
  const { outcome, keys, sent } = await run(setup);
  expect(outcome).toMatch(wording);
  expect(outcome).toMatch(/not delivered.*Terminal t9 state: (?:blocked|unreported)/u);
  expect(outcome).not.toMatch(/is not confirmed automatically/iu);
  expect(outcome).not.toMatch(/\/work|\/home\/|SCREEN-MARK/u);
  expect(keys).toEqual([]);
  expect(sent).toEqual([]);
});

const pressedOnce: readonly (readonly [string, Setup, RegExp])[] = [
  ["按了框不走", { stuck: true, cursor: 1 }, /did not react/u],
  ["确认的键没送出去", { keysFail: true, cursor: 1 }, /key could not be sent/u],
];
for (const [name, setup, wording] of pressedOnce) it(`${name}：确认只按一次，不发话`, async () => {
  const { outcome, keys, sent } = await run(setup);
  expect(outcome).toMatch(wording);
  expect(outcome).not.toContain("raw key failure");
  expect(keys).toEqual(["enter"]);
  expect(sent).toEqual([]);
});

const other = apiKeyDialog("...789", ABOVE);
it.each([0, 1])("核目录那会儿换成了别的框：一个键都不按（光标起先在第 %i 项）", async (start) => {
  const { outcome, keys } = await run({
    cursor: start,
    whileChecking: (screen) => { screen.dialog = other; },
  });
  expect(keys).toEqual([]);
  expect(outcome).toMatch(/unrecognized/u);
});

it("核目录那会儿光标挪了：这一眼不按，重看以后按新的位置来", async () => {
  let moved = false;
  const { outcome, keys } = await run({
    cursor: 1,
    whileChecking: (screen) => { if (!moved) { moved = true; screen.cursor = 0; } },
  });
  expect(keys).toEqual(["down", "enter"]);
  expect(outcome).toContain("trustConfirmed");
});

it("读屏没读全：不按，读全了才按", async () => {
  const seen: number[] = [];
  const { outcome, keys } = await run({ onRead: (screen, reads) => { screen.complete = reads > 5; seen.push(reads); } });
  expect(keys).toEqual(["down", "enter"]);
  expect(outcome).toContain("trustConfirmed");
  const never = await run({ onRead: (screen) => { screen.complete = false; } });
  expect(never.keys).toEqual([]);
  expect(never.outcome).toMatch(/screen of the program could not be read/u);
});

const neverSettles: readonly (readonly [string, Setup])[] = [
  ["光标一直在变", { onRead: (screen, reads) => { screen.cursor = reads % 2; } }],
  ["核完目录再看那一眼总没读全", { onRead: (screen, reads) => { screen.complete = reads % 2 === 1; } }],
  ["看清过一眼，后来再也没读全", { onRead: (screen, reads) => { screen.complete = reads === 1; } }],
];
for (const [name, setup] of neverSettles) it(`信任框一直在，${name}：到点写停在信任框上，不写没响应，一个键都不按`, async () => {
  const { outcome, keys, sent } = await run(setup);
  expect(outcome).toMatch(/stopped at a trust dialog that kept changing or could not be read in full/u);
  expect(outcome).not.toMatch(/did not respond/u);
  expect([keys, sent]).toEqual([[], []]);
});

it("框只画了一半认不出，下一眼就好了：不算停住，照样确认", async () => {
  const { outcome, keys } = await run({ onRead: (screen, reads) => { screen.dialog = reads === 1 ? other : trustAt(CWD); } });
  expect(keys).toEqual(["down", "enter"]);
  expect(outcome).toContain("trustConfirmed");
});

const saysOtherwise: readonly (readonly [string, HerdrStatus])[] = [
  ["出错了", { state: "error", app: "claude-code", kind: "quota", msg: "usage limit" }],
  ["在问别的事", { state: "blocked", app: "claude-code", kind: "question", msg: "pick one" }],
  ["在等登录", { state: "blocked", app: "claude-code", kind: "login", msg: "log in" }],
  ["要的是别的许可", { state: "blocked", app: "claude-code", kind: "permission", msg: "run a command" }],
  ["停住了，说明写的是别的", { state: "blocked", app: "claude-code", msg: "waiting for a tool" }],
];
for (const [name, status] of saysOtherwise) it(`屏上是信任框、目录也对，程序自己却说${name}：不按键、不发话，写明停在像信任框的框上、跟它报的对不上`, async () => {
  const { outcome, keys, sent } = await run({ dialog: { ...trustAt(CWD), status } });
  expect(outcome).toMatch(/looks like a trust dialog, but the status it reports does not say so/u);
  expect(outcome).toContain(`Terminal t9 state: ${status.state}.`);
  expect(outcome).not.toContain(status.msg ?? "");
  expect([keys, sent]).toEqual([[], []]);
});

const says = (state: "idle" | "done"): HerdrStatus => ({ state });
// agy 这份是规矩照着写的手画样本，真 agy 的框现在认不出（#1629）。
const openBoxes: readonly (readonly [string, Setup, readonly string[]])[] = [
  ["Claude 的框", {}, ["down", "enter"]],
  ["agy 的框", { adapter: "builtin:agy", cwd: "/work/repo", rawScreen: AGY_TRUST }, ["enter"]],
];
for (const state of ["idle", "done"] as const) for (const [name, setup, expected] of openBoxes) {
  it(`${name}还开着、程序却报 ${state}：先核目录确认，确认完才发话`, async () => {
    const { outcome, keys, execs, sent } = await run({ ...setup, status: () => says(state) });
    expect(execs.length).toBeGreaterThan(0);
    expect(keys).toEqual(expected);
    expect(sent).toEqual(["go"]);
    expect(outcome).toContain("trustConfirmed");
  });
  it(`${name}开着、报 ${state}、目录对不上：一个键都不按，不发话`, async () => {
    const { outcome, keys, sent } = await run({ ...setup, cwd: "/work/elsewhere", dialog: trustAt(CWD), status: () => says(state) });
    expect(outcome).toMatch(/does not match/u);
    expect([keys, sent]).toEqual([[], []]);
  });
}

it("确认以后旧画面还留着、程序报 idle：照旧发话，不当成没反应", async () => {
  // 头两眼（认框、核完目录再看）还停在框上，按了回车以后报 idle，框的画面没走。
  const { outcome, keys, sent } = await run({
    stuck: true, cursor: 1,
    status: (reads) => (reads < 2 ? { state: "blocked", kind: "permission", msg: "trust this folder" } : says("idle")),
  });
  expect(outcome).toContain("trustConfirmed");
  expect([keys, sent]).toEqual([["enter"], ["go"]]);
});

it("先报忙、后来报 idle 时屏上冒出了框：发话前再看一眼，不发", async () => {
  let looked = false;
  const { outcome, keys, sent } = await run({ status: () => { const state = looked ? "idle" : "working"; looked = true; return { state }; } });
  expect(outcome).toMatch(/trust dialog that showed up just before the message/u);
  expect([keys, sent]).toEqual([[], []]);
});

it("报 idle、屏却读不全：不知道有没有框，不发话", async () => {
  const { outcome, keys, sent } = await run({ status: () => says("idle"), onRead: (screen) => { screen.complete = false; } });
  expect(outcome).toMatch(/screen of the program could not be read/u);
  expect([keys, sent]).toEqual([[], []]);
});

it("不报状态的程序停在信任框上：一样先核目录再确认，才发话", async () => {
  const { outcome, keys, sent } = await run({ reportsStatus: false });
  expect(outcome).toContain("trustConfirmed");
  expect([keys, sent]).toEqual([["down", "enter"], ["go"]]);
});

it("不报状态的程序停在别的框上：不发话", async () => {
  const { outcome, keys, sent } = await run({ reportsStatus: false, dialog: apiKeyDialog("...789", ABOVE) });
  expect(outcome).toMatch(/unrecognized/u);
  expect([keys, sent]).toEqual([[], []]);
});

it("在等登录、屏上没有认得的菜单：写停在登录框上", async () => {
  const { outcome } = await run({ rawScreen: "Waiting for sign-in", status: () => ({ state: "blocked", kind: "auth" }) });
  expect(outcome).toMatch(/stopped at a login dialog/u);
});

it("框后面还跟着正文：排版认不准，一个键都不按", async () => {
  const { outcome, keys, sent } = await run({ below: "\n more output after the dialog" });
  expect(outcome).toMatch(/wording or layout/u);
  expect([keys, sent]).toEqual([[], []]);
});

const thenReportsIdle = (reads: number): HerdrStatus => (reads < 2 ? { state: "blocked", kind: "permission", msg: "trust this folder" } : says("idle"));
const opensNext: readonly (readonly [string, (screen: Screen) => void, RegExp])[] = [
  ["别的目录的信任框", (screen) => { screen.dialog = trustAt("/work/elsewhere"); }, /trust dialog that showed up just before the message/u],
  ["不认识的框", (screen) => { screen.dialog = other; }, /unrecognized/u],
  ["读不全的屏", (screen) => { screen.complete = false; }, /screen of the program could not be read/u],
];
for (const [name, afterEnter, wording] of opensNext) it(`确认以后又出了${name}、程序报 idle：不发话，不再按键`, async () => {
  const { outcome, keys, sent } = await run({ stuck: true, cursor: 1, status: thenReportsIdle, afterEnter });
  expect(outcome).toMatch(wording);
  expect([keys, sent]).toEqual([["enter"], []]);
});

const fromWorktree = trustAt(MAIN, { openedFrom: CWD, scope: "repository" });

it("在 git worktree 里起、三样都对：确认一次，写明是整个仓库", async () => {
  const { outcome, keys } = await run({ dialog: fromWorktree, resolveProject: () => Promise.resolve(PROJECT) });
  expect(outcome).toBe('{"trustConfirmed":"repository"}');
  expect(keys).toEqual(["down", "enter"]);
});

const unanswered: readonly (readonly [string, Setup])[] = [
  ["认项目一直没答", { resolveProject: () => new Promise(() => undefined) }],
  ["认项目出错", { resolveProject: () => Promise.reject(new Error("raw lookup failure /work")) }],
  ["起在远端却没说是哪台的编号，会拿主控机上同名的目录去认", { machine: "box2", resolveProject: () => Promise.resolve(PROJECT) }],
  ["起在远端却写成主控机的编号", { machine: "box2", machineCode: LOCAL_MACHINE_CODE, resolveProject: () => Promise.resolve(PROJECT) }],
];
for (const [name, setup] of unanswered) it(`在 git worktree 里起、${name}：一个键都不按、不发话，写明没法核实`, async () => {
  const { outcome, keys, sent } = await run({ dialog: fromWorktree, ...setup });
  expect([keys, sent]).toEqual([[], []]);
  expect(outcome).toMatch(/trust dialog.*could not be verified/u);
  expect(outcome).not.toMatch(/\/work|raw lookup/u);
});

it("不报状态的程序，起来 3 秒才画出信任框：之前不当成过了框，先确认再发话", async () => {
  const { outcome, keys, sent } = await run({ reportsStatus: false, appearsAfterMs: 3_000 });
  expect(keys).toEqual(["down", "enter"]);
  expect(sent).toEqual(["go"]);
  expect(outcome).toContain("trustConfirmed");
});
