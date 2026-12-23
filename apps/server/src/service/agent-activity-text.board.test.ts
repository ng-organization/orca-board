// 看板左栏名字下面那行小字，从外面测：喂给后台一串终端事件，看交办人看板上这个 AI 的 activity。
//
//   等人、出错               → msg 原话，英文也留着
//   其余状态，msg 是自带状态  → 不显示它，往下看标题
//   其余状态，msg 是别的话    → 照旧显示，不管中文英文
//   用到标题，没过时          → 显示标题
//   用到标题，过时或不知道    → 留空
//
// 过时：标题最后一次变过以后，又开始了新的一轮。从停着或出错再开始干活才算新的一轮；一轮结束不算，
// 等人之后接着干也不算。这两种情况轮次的数字都会加一（见夹具开头），所以不能只比数字。
import { afterEach, describe, expect, it } from "vitest";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import {
  ActivityScene, DONE, REAL_SAMPLES, closeScenes, working, type StatusSample,
} from "./agent-activity-text-test-fixture.ts";

afterEach(closeScenes);

const OLD_TITLE = "Fix login redirect";
const NEW_TITLE = "Write release notes";
/** 后台从第一轮就看着的终端：标题说的就是眼下这一轮。 */
const FIRST_ROUND: StatusSample = { turn: 0, title: OLD_TITLE, status: working() };

const blocked = (kind: string): HerdrStatus => ({ state: "blocked", app: "claude-code", kind });
const ERROR: HerdrStatus = { state: "error", app: "claude-code" };

/** 从第一轮开始看，干完一轮、又开始第二轮；标题一直没变。 */
async function openInSecondRound(status: HerdrStatus): Promise<ActivityScene> {
  const scene = await ActivityScene.open(FIRST_ROUND);
  await scene.report(DONE);
  await scene.report(status);
  return scene;
}

describe("程序自带的状态不当成在干什么", () => {
  it.each(["1 shell still running", "2 shells still running", "1 monitor still running"])(
    "正在干活、msg 是「%s」：显示没过时的标题", async (msg) => {
      const scene = await ActivityScene.open({ ...FIRST_ROUND, status: working(msg) });
      expect(scene.line()).toBe(OLD_TITLE);
    },
  );

  it("正在干活、msg 是自带状态、标题也过时了：留空，不拿别的话凑", async () => {
    const scene = await openInSecondRound(working("1 shell still running"));
    expect(scene.line()).toBeNull();
  });

  it("停着时 msg 是自带状态，一样不显示", async () => {
    const scene = await ActivityScene.open(FIRST_ROUND);
    await scene.report({ ...DONE, msg: "1 shell still running" });
    expect(scene.line()).toBe(OLD_TITLE);
  });

  it.each([
    "Reading the failed CI job's log",
    "Checking why 2 shells are still running",
    "Running cd /work/alpha && pnpm test…",
    "正在核对登录跳转",
  ])("真在说干什么的照样显示：%s", async (msg) => {
    const scene = await openInSecondRound(working(msg));
    expect(scene.line()).toBe(msg);
  });
});

describe("等人和出错时，原话一字不动", () => {
  it.each([
    { name: "等批准", report: blocked("permission"), msg: "Claude needs your permission to use Bash", shown: "waiting" },
    { name: "等回答", report: blocked("question"), msg: "Claude has a question", shown: "waiting" },
    { name: "登录失效", report: blocked("auth"), msg: "Session expired", shown: "waiting" },
    { name: "出错", report: ERROR, msg: "Claude usage limit reached. Your limit will reset at 5pm.", shown: "error" },
    { name: "等人时碰巧是自带状态那句", report: blocked("question"), msg: "1 shell still running", shown: "waiting" },
    { name: "出错时碰巧是自带状态那句", report: ERROR, msg: "1 shell still running", shown: "error" },
  ])("$name", async ({ report, msg, shown }) => {
    const scene = await openInSecondRound(working("1 shell still running"));
    await scene.report({ ...report, msg });
    expect(scene.agent().status).toBe(shown);
    expect(scene.line()).toBe(msg);
  });
});

describe("过时的标题不显示", () => {
  it("说的就是这一轮：干活时显示，这一轮干完停下也还显示", async () => {
    const scene = await ActivityScene.open(FIRST_ROUND);
    expect(scene.line()).toBe(OLD_TITLE);
    await scene.report(DONE);
    expect(scene.line()).toBe(OLD_TITLE);
  });

  it("这一轮被打断停下，状态先到、轮次后到，也不算新的一轮", async () => {
    const scene = await ActivityScene.open(FIRST_ROUND);
    await scene.report({ state: "idle", app: "claude-code" });
    expect(scene.line()).toBe(OLD_TITLE);
  });

  it("又开始了新的一轮：干活时不显示，这一轮干完也不回来", async () => {
    const scene = await openInSecondRound(working());
    expect(scene.line()).toBeNull();
    await scene.report(working("Reading the failed CI job's log"));
    await scene.report(DONE);
    expect(scene.line()).toBeNull();
  });

  it("新一轮里标题变了就显示新的，到再下一轮又过时", async () => {
    const scene = await openInSecondRound(working());
    await scene.retitle(NEW_TITLE);
    expect(scene.line()).toBe(NEW_TITLE);
    await scene.report(DONE);
    expect(scene.line()).toBe(NEW_TITLE);
    await scene.report(working("1 shell still running"));
    expect(scene.line()).toBeNull();
  });

  it("停着时标题变了：显示；接着开始新的一轮就过时", async () => {
    const scene = await openInSecondRound(working());
    await scene.report(DONE);
    await scene.retitle(NEW_TITLE);
    expect(scene.line()).toBe(NEW_TITLE);
    await scene.report(working());
    expect(scene.line()).toBeNull();
  });

  it("新一轮里又报一遍同样的标题，不算变过", async () => {
    const scene = await openInSecondRound(working());
    await scene.retitle(OLD_TITLE);
    expect(scene.line()).toBeNull();
  });

  it("断线时漏了事件：重连后轮次往前走了、标题没变，也算过时", async () => {
    const scene = await ActivityScene.open(FIRST_ROUND);
    await scene.report(DONE);
    await scene.reconnectWith({ turn: 2, title: OLD_TITLE, status: DONE });
    expect(scene.line()).toBeNull();
  });

  it("出错停下以后再开始干活，算新的一轮", async () => {
    const scene = await ActivityScene.open(FIRST_ROUND);
    await scene.report(ERROR);
    await scene.report(working());
    expect(scene.line()).toBeNull();
  });

  it("同一轮中间停下等批准，批准后接着干，不算新的一轮", async () => {
    const scene = await ActivityScene.open(FIRST_ROUND);
    await scene.report(blocked("permission"));
    await scene.report(working("1 shell still running"));
    expect(scene.line()).toBe(OLD_TITLE);
  });
});

describe("后台刚看到一个终端", () => {
  it.each([
    { name: "第一轮正在干活", turn: 0, status: working(), shown: OLD_TITLE },
    { name: "第一轮刚干完，还没开始第二轮", turn: 1, status: DONE, shown: OLD_TITLE },
    { name: "第二轮正在干活", turn: 1, status: working(), shown: null },
    { name: "干完好几轮停着", turn: 5, status: DONE, shown: null },
  ])("$name", async ({ turn, status, shown }) => {
    const scene = await ActivityScene.open({ turn, title: OLD_TITLE, status });
    expect(scene.line()).toBe(shown);
  });

  it("后台重启：原来没过时的标题也不知道是哪一轮的了，留空；标题再变才显示", async () => {
    const scene = await openInSecondRound(working());
    await scene.retitle(NEW_TITLE);
    await scene.report(DONE);
    expect(scene.line()).toBe(NEW_TITLE);

    await scene.restartBoard();
    expect(scene.line()).toBeNull();
    await scene.retitle("Tidy the changelog");
    expect(scene.line()).toBe("Tidy the changelog");
  });
});

describe("各家 AI 程序的真实样本", () => {
  it.each([
    { name: "Claude Code 正在干活", sample: REAL_SAMPLES.claudeWorking, shown: "Running checks and patches in queued batches" },
    { name: "Claude Code 后台有东西在跑", sample: REAL_SAMPLES.claudeBackground, shown: "Fix login redirect" },
    { name: "Claude Code 停着", sample: REAL_SAMPLES.claudeDone, shown: null },
    { name: "agy 停着", sample: REAL_SAMPLES.agyDone, shown: "The trial summary is ready: summary.md (13 lines)" },
  ])("$name", async ({ sample, shown }) => {
    const scene = await ActivityScene.open(sample);
    expect(scene.line()).toBe(shown);
  });

  it("agy 的标题在状态里和窗口上各有一份：过时了两份都不显示", async () => {
    // 只取到过 agy 停着时的真样本；正在干活这几步是照它的格式造的。
    const { title, status } = REAL_SAMPLES.agyDone;
    const quiet = { app: status.app, title: status.title } as const;
    const scene = await ActivityScene.open({ turn: 0, title, status: { ...quiet, state: "working" } });
    expect(scene.line()).toBe("Fix login redirect");
    await scene.report({ ...quiet, state: "done" });
    await scene.report({ ...quiet, state: "working" });
    expect(scene.line()).toBeNull();
  });
});

it("自带状态不显示了，它的变化照样算「最近一次动静」", async () => {
  const scene = await openInSecondRound(working("1 shell still running"));
  scene.passMinutes(10);
  await scene.report(working("2 shells still running"));
  expect(scene.agent().lastActivityAt).toBe(scene.nowIso());
});
