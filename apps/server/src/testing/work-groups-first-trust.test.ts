// 验收测试：Claude 一启动就停在框上时，起负责人、起调度各该怎样。
// 标准：报错和日志只写哪一类框、哪一步没成、终端地址和状态、下一步怎么办，不带屏幕上的字和本机路径。
// 黑盒：真后台 + 假 herdr-core，只经 HTTP 起人，看按了哪些键、发了什么话、回了什么、日志写了什么、剩下什么。
// 画面照真起一次抓下来的画，见 claude-startup-dialogs-test-fixture.ts。
import { homedir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { addDirectoryDialog, apiKeyDialog, trustDialog, type Dialog, type TrustDialogOptions } from "./claude-startup-dialogs-test-fixture.ts";
import { call, runCleanups } from "./work-groups-805-test-fixture.ts";
import {
  DISPATCH_ROUTE, LEAD_ROUTE, PROMPT, REPO, bootClaude, createTrustHarness, launchedRole, leftoversOf, readLogs, type Route, type TrustHarness,
} from "./work-groups-first-trust-test-fixture.ts";
import { runTimed } from "./work-groups-spawn-delivery-test-fixture.ts";

afterEach(async () => {
  vi.useRealTimers();
  await runCleanups();
});

const CWD = "/srv/orca/worktrees/wk-trust";
const ROUTES = [LEAD_ROUTE, DISPATCH_ROUTE] as const;
const NAMES = { lead: "起负责人", dispatcher: "起调度" } as const;

/** 屏幕上才有的几样记号：旧输出、邮箱、几种样子的密钥。拼出来写，免得被当成真密钥拦下。 */
const FAKE_KEYS = [["sk", "ant", "api03", "Zq7".repeat(12)].join("-"), ["ghp", "Ab3".repeat(12)].join("_"), `Bearer ${"Yt5".repeat(12)}`];
const SCREEN_ONLY = ["OLD-OUTPUT-MARK", "someone@example.invalid", ...FAKE_KEYS];
const DIALOG_WORDS = ["No, exit", "Yes, I trust", "Files here can run", "enter to confirm", "start without it", "ANTHROPIC_API_KEY"];

interface Attempt {
  readonly h: TrustHarness;
  readonly server: RunningServer;
  readonly route: Route;
  readonly res: ApiResult;
  readonly groupsBefore: string;
}

interface AttemptOptions {
  readonly cwd?: string;
  readonly before?: (h: TrustHarness) => void;
}

async function attempt(route: Route, dialog: Dialog, options: AttemptOptions = {}): Promise<Attempt> {
  const h = await createTrustHarness();
  const server = await bootClaude(h);
  const groupsBefore = (await call(server, "GET", "/work-groups")).text;
  h.dialogs.dialog = dialog;
  options.before?.(h);
  return { h, server, route, res: await runTimed(h, () => route.start(server, options.cwd ?? CWD)), groupsBefore };
}

const localId = (address: string): string => address.slice(address.lastIndexOf("/") + 1);

/** 日志里既提到这个终端、又提到信任框的那几行。 */
function logLinesAbout({ h, route }: Attempt, kind: RegExp): readonly string[] {
  const terminal = new RegExp(String.raw`\b${localId(launchedRole(h, route).address)}\b`, "u");
  return readLogs(h).split("\n").filter((line) => terminal.test(line) && kind.test(line));
}

function expectConfirmedOnce(run: Attempt): void {
  const { h, route, res } = run;
  expect(res.status, `${NAMES[route.role]}应起成：${res.text.slice(0, 400)}`).toBe(200);
  const { address } = launchedRole(h, route);
  expect(h.dialogs.consents, "只确认一次").toEqual([address]);
  expect(h.dialogs.presses.at(-1), "确认之后不再按任何键").toEqual({ address, key: "enter" });
  expect(h.dialogs.textsIntoDialog, "框还在时不发话").toEqual([]);
  const texts = h.core.sendsTo(address).map((send) => send.text);
  expect(texts, "第一句话恰好送到一次").toHaveLength(1);
  expect(texts[0]).toContain(PROMPT);
  expect(h.delivery.attempts.map((a) => a.state), "能收字了才发").toEqual(["idle"]);
  expect(logLinesAbout(run, /trust/iu), "确认过信任框写进日志").not.toEqual([]);
}

const NOT_DONE = /(?:\bnot\b|n't|never|cannot|fail\w*)[^"]*(?:deliver|sent|send|start|launch|confirm)/iu;
const BY_HAND = /by hand|manual|yourself/iu;
const RETRY = /retry|try again|re-?run|\bagain\b/iu;
const MISMATCH = /mismatch|(?:\bnot\b|n't|different|another|other)[^"]*(?:match|same|director|folder)|(?:director|folder)[^"]*(?:\bnot\b|n't|differ|mismatch)/iu;

/** 报错和日志：该有的几样都有，屏幕上的字、密钥、本机路径一样没有。 */
function expectExplained(run: Attempt, kind: RegExp): void {
  const { h, route, res } = run;
  expect(res.status, `应报错：${res.text.slice(0, 400)}`).toBeGreaterThanOrEqual(400);
  expect(res.text, "写明停在哪一类框").toMatch(kind);
  expect(res.text, "写明哪一步没成").toMatch(NOT_DONE);
  expect(res.text, "写明终端地址").toMatch(new RegExp(String.raw`\b${localId(launchedRole(h, route).address)}\b`, "u"));
  expect(res.text, "写明终端当时的状态").toMatch(/blocked|unreported|unknown|no status|not report/iu);
  expect(res.text, "终端已经撤掉：下一步是在同一个目录里手工起一次").toMatch(BY_HAND);
  expect(res.text, "写明答完再重试").toMatch(RETRY);
  expect(logLinesAbout(run, kind), "日志里也写明真正的原因").not.toEqual([]);
  const said = { 报错: res.text, 日志: readLogs(h) };
  for (const [where, text] of Object.entries(said)) {
    expect([...SCREEN_ONLY, ...DIALOG_WORDS].filter((mark) => text.includes(mark)), `${where}里不带屏幕上的字`).toEqual([]);
    expect(text, `${where}里不带本机路径`).not.toMatch(/\/srv\/(?:orca|data)/u);
  }
}

async function expectCleaned({ h, server, route, groupsBefore }: Attempt): Promise<void> {
  expect([...h.dialogs.textsIntoDialog, ...h.core.sendsTo(launchedRole(h, route).address)], "没发过话").toEqual([]);
  expect(await leftoversOf(h, server, route), "终端（连带占着的账号）、名额、角色目录、凭证、工作组都撤干净")
    .toEqual({ terminals: [], slots: [], files: [], tokenStatus: 401, groups: groupsBefore });
}

const ABOVE = SCREEN_ONLY.map((mark) => ` ${mark}`);
const TRUST = /trust/iu;
const trustAt = (directory: string, rest: Partial<TrustDialogOptions> = {}): Dialog => trustDialog({ directory, above: ABOVE, ...rest });

describe("停在信任框上，屏上的目录正是这次要起的", () => {
  for (const route of ROUTES) it(`${NAMES[route.role]}：只确认一次，起成，第一句话恰好送到一次，日志写明确认过`, async () => {
    const run = await attempt(route, trustAt(CWD));
    expectConfirmedOnce(run);
    expect(readLogs(run.h), "日志里不带本机路径").not.toContain(CWD);
    expect(SCREEN_ONLY.filter((mark) => `${run.res.text}${readLogs(run.h)}`.includes(mark)), "也不带屏幕上的字").toEqual([]);
  });

  // 起负责人的命令输出这一批不写，只写日志。
  it("起调度：命令输出里也写明确认过", async () => {
    const run = await attempt(DISPATCH_ROUTE, trustAt(CWD));
    expect(run.res.status, run.res.text.slice(0, 400)).toBe(200);
    expect(run.res.text).toMatch(TRUST);
  });

  it("起负责人：窄屏把目录从字中间断成几行，认得出是同一个", async () => {
    const cwd = `/srv/orca/worktrees/${"a-very-long-directory-name-".repeat(4)}end`;
    const run = await attempt(LEAD_ROUTE, trustAt(cwd, { columns: 60 }), { cwd });
    expect(run.h.dialogs.consents, "只确认一次").toHaveLength(1);
    expectConfirmedOnce(run);
  });

  it("起负责人：给的目录是软链接，屏上是真实位置，认得出是同一个", async () => {
    const real = "/srv/data/worktrees/wk-trust";
    const run = await attempt(LEAD_ROUTE, trustAt(real), { before: (h) => { h.dialogs.links.set(CWD, real); } });
    expect(run.h.dialogs.consents, "只确认一次").toHaveLength(1);
    expectConfirmedOnce(run);
  });

  it("起负责人：确认之后它还要忙 8 秒才能收字，等到能收字才发", async () => {
    const run = await attempt(LEAD_ROUTE, trustAt(CWD), {
      before: (h) => { h.delivery.plan = [{ afterMs: 0, state: "working" }, { afterMs: 8_000, state: "idle" }]; },
    });
    expectConfirmedOnce(run);
    expect(run.h.delivery.attempts[0]?.atMs ?? -1).toBeGreaterThanOrEqual(8_000);
  });

  it("起负责人：按了同意框却不走，不再按第二次；撤干净，如实报", async () => {
    const run = await attempt(LEAD_ROUTE, trustAt(CWD), { before: (h) => { h.dialogs.stuck = true; } });
    expect(run.h.dialogs.consents, "同意只按一次").toHaveLength(1);
    expectExplained(run, TRUST);
    await expectCleaned(run);
  });
});

describe("停在信任框上，屏上的目录不是这次要起的", () => {
  const wrapsAfterCwd = `/srv/orca/worktrees/${"b".repeat(56 - "/srv/orca/worktrees/".length)}`;
  const spaced = "/srv/orca/work trees/with some more words/in the path so it wraps/repo-1";
  const cases: readonly { readonly name: string; readonly cwd?: string; readonly dialog: Dialog }[] = [
    { name: "完全是另一个", dialog: trustAt("/srv/orca/worktrees/other") },
    { name: "多出一截", dialog: trustAt(`${CWD}-2`) },
    { name: "少一截", dialog: trustAt(CWD.slice(0, -2)) },
    { name: "是它的上级", dialog: trustAt("/srv/orca/worktrees") },
    { name: "是它的下级", dialog: trustAt(`${CWD}/apps`) },
    { name: "折行后头一行正好等于这次的目录，后面还有一截", cwd: wrapsAfterCwd, dialog: trustAt(`${wrapsAfterCwd}-old-copy`, { columns: 60 }) },
    { name: "这次的目录只出现在框上面的旧输出里", dialog: trustAt("/srv/orca/worktrees/other", { above: [...ABOVE, ` ${CWD}`] }) },
    { name: "目录名带空格又折了行，断开处有没有空格看不准", cwd: spaced, dialog: trustAt(spaced, { columns: 60 }) },
    { name: "目录对，但同意的范围还带上整个主目录", dialog: trustAt(CWD, { scope: "repository and home" }) },
    { name: "目录对，标题也是平常那句，但屏上说这是主目录", dialog: trustAt(CWD, { isHome: true }) },
  ];
  for (const c of cases) it(`起负责人：${c.name}——一个键都不按，撤干净，报错写明对不上`, async () => {
    const run = await attempt(LEAD_ROUTE, c.dialog, c.cwd !== undefined ? { cwd: c.cwd } : {});
    expectExplained(run, TRUST);
    expect(run.res.text, "目录看得准的，写明屏上的目录对不上").toMatch(c.name.startsWith("目录") ? TRUST : MISMATCH);
    expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
    await expectCleaned(run);
  });

  // 在子目录里起，屏上只写仓库根、没有 Opened from 那一行：看不出是从哪儿起的，一律不确认。
  for (const route of ROUTES) for (const [where, root] of [["仓库", REPO], ["git 分出来的工作目录", CWD]] as const) {
    it(`${NAMES[route.role]}：在${where}的子目录里起，屏上只写它的根目录——一个键都不按，撤干净，下一步写从仓库根起或手工确认一次`, async () => {
      const run = await attempt(route, trustAt(root, { scope: "repository" }), { cwd: `${root}/apps/server` });
      expectExplained(run, TRUST);
      expect(run.res.text, "写明屏上的目录对不上").toMatch(MISMATCH);
      expect(run.res.text, "下一步：从仓库根起").toMatch(/\broot\b|top[- ]level/iu);
      expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
      await expectCleaned(run);
    });
  }

  it("起调度：屏上是另一个目录——一个键都不按，撤干净，报错写明对不上", async () => {
    const run = await attempt(DISPATCH_ROUTE, trustAt(`${CWD}-2`));
    expectExplained(run, TRUST);
    expect(run.res.text, "写明屏上的目录对不上").toMatch(MISMATCH);
    expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
    await expectCleaned(run);
  });
});

// 点「是」信任的是整个仓库，这一批见到 Opened from 就不确认；第二批再改成三样都对就确认，只换这一段。
describe("在 git 分出来的工作目录里起：屏上是主仓库，多一行 Opened from", () => {
  const ONCE_BY_HAND = /\bonce\b[^".]*(?:by hand|manual|yourself)|(?:by hand|manual\w*|yourself)[^".]*\bonce\b/iu;
  for (const route of ROUTES) it(`${NAMES[route.role]}：主仓库和工作目录都对，也一个键都不按，撤干净，写明要先手工确认一次`, async () => {
    const run = await attempt(route, trustAt(REPO, { openedFrom: CWD, scope: "repository" }));
    expectExplained(run, TRUST);
    expect(run.res.text, "写明要先手工确认一次").toMatch(ONCE_BY_HAND);
    expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
    await expectCleaned(run);
  });
});

// 旧版的框在主目录里起时屏上未必写明是主目录，所以不能只靠屏上那句，要另外核一遍。
describe("信任的会是整个主目录，屏上却没写明", () => {
  const said = (run: Attempt): string => `${run.res.text}${logLinesAbout(run, TRUST).join("")}`;
  async function expectHomeRefused(run: Attempt): Promise<void> {
    expectExplained(run, TRUST);
    expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
    await expectCleaned(run);
  }

  for (const route of ROUTES) it(`${NAMES[route.role]}：这次要起的目录就是主目录——一个键都不按，撤干净`, async () => {
    const run = await attempt(route, trustAt(homedir()), { cwd: homedir() });
    expect(said(run), "不带主目录的路径").not.toContain(homedir());
    await expectHomeRefused(run);
  });

  it("起负责人：给的目录是软链接，真实位置就是主目录——一个键都不按，撤干净", async () => {
    const run = await attempt(LEAD_ROUTE, trustAt(homedir()), { before: (h) => { h.dialogs.links.set(CWD, homedir()); } });
    expect(said(run), "不带主目录的路径").not.toContain(homedir());
    await expectHomeRefused(run);
  });
});

describe("停在别的框上", () => {
  const ADD_DIRECTORY = /add\w*[ -](?:an? )?(?:new |extra |another )?(?:director|folder)|(?:director|folder)\w*[ -]add/iu;
  const ANY_KIND = /unrecogni[sz]ed|unknown|not recogni[sz]e|log ?in|sign ?in/iu;
  for (const route of ROUTES) {
    it(`${NAMES[route.role]}：停在加目录的框上——一个键都不按，撤干净，报错写明是哪一类框`, async () => {
      const run = await attempt(route, addDirectoryDialog(CWD, ABOVE));
      expectExplained(run, ADD_DIRECTORY);
      expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
      await expectCleaned(run);
    });

    it(`${NAMES[route.role]}：停在不认识的框上，屏上有密钥——一个键都不按，撤干净，屏上的字和密钥都不带出来`, async () => {
      const run = await attempt(route, apiKeyDialog(["sk", "ant", "...789", "abcdefghijklmnop"].join("-"), ABOVE));
      expectExplained(run, ANY_KIND);
      expect(`${run.res.text}${readLogs(run.h)}`, "屏上露出来的那截密钥也不带").not.toContain("abcdefghijklmnop");
      expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
      await expectCleaned(run);
    });
  }

  it("起负责人：终端没撤成、还留着的，报错改说到那个终端上看", async () => {
    const run = await attempt(LEAD_ROUTE, trustAt(`${CWD}-2`), {
      before: ({ spawn }) => { spawn.dispatch.killTerminal = () => Promise.reject(new Error("kill refused")); },
    });
    const { address } = launchedRole(run.h, LEAD_ROUTE);
    expect(run.res.text).toMatch(new RegExp(String.raw`(?:look|check|attach|open|answer|go to|see)[^"]*\b${address}\b|\b${address}\b[^"]*(?:look|check|attach|open|answer|go to|see)`, "iu"));
    expect(run.res.text, "终端还在，不叫人另外手工起一次").not.toMatch(BY_HAND);
    expect(run.res.text, "不带异常原文").not.toContain("kill refused");
  });
});
